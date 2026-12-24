// File: src/services/transactions/handlers/confirmTransaction.js
"use strict";

const { treasurySystemTypeForMode } = require("../../treasuryRegistry");
const createError = require("http-errors");
const logger = require("../../../utils/logger");
const { isReferralEligibleMode } = require("../../../utils/accountMode");
const { getTxMetrics } = require("../../txMetrics");

const runtime = require("../shared/runtime");
const { captureSenderReserve, creditReceiverFunds, creditTreasuryRevenue, resolveTreasuryFromSystemType, normalizeTreasurySystemType, startTxSession, maybeSessionOpts, assertTransition, runInTransaction, isTransactionLevelError, safeAbort, safeEndSession } = runtime;

/**
 * Modèles liés PARESSEUSEMENT : chaque accès de propriété va chercher le
 * modèle au moment de l'usage. Les déstructurer directement résolvait la
 * connexion Mongo au chargement du fichier, ce qui rendait ce module
 * impossible à charger hors d'un serveur démarré.
 */
const { User, Transaction } = runtime.lazyModels(["User", "Transaction"]);

const { notifyTransactionEvent } = require("../transactionNotificationService");
const { publishDomainEvent } = require("../../events/publisher");
const {
  sanitize,
  toFloat,
  round2,
  verifySecurityAnswerHash,
  LOCK_MINUTES,
} = require("../shared/helpers");
const {
  BLOCKS,
  MAX_TOTAL_ATTEMPTS,
  planAttempt,
  reserveAttemptUpdate,
} = require("../shared/confirmAttempts");

const {
  normalizeCurrency,
  getCountryKey,
  getCurrencyByCountry,
  validatePaynovalUserProfile,
} = require("./corridorValidation");

const { assertUserCanTransact } = require("../shared/transactionEligibility");

const INTERNAL_FLOW = "PAYNOVAL_INTERNAL_TRANSFER";

const OUTBOUND_EXTERNAL_FLOWS = new Set([
  "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
  "PAYNOVAL_TO_CARD_PAYOUT",
]);

const INBOUND_EXTERNAL_FLOWS = new Set([
  "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
  "CARD_TOPUP_TO_PAYNOVAL",
]);

const DEFAULT_FEES_TREASURY_SYSTEM_TYPE = "FEES_TREASURY";
const DEFAULT_FEES_TREASURY_LABEL = "PayNoval Fees Treasury";

const USER_CORRIDOR_SELECT = [
  "_id",
  "fullName",
  "email",
  "phone",
  "phoneNumber",

  "emailVerified",
  "isEmailVerified",
  "emailVerifiedAt",
  "emailVerification",
  "verifications",

  "phoneVerified",
  "isPhoneVerified",
  "phoneVerifiedAt",
  "phoneVerification",

  "country",
  "countryCode",
  "selectedCountry",
  "residenceCountry",
  "nationality",

  "currency",
  "currencyCode",
  "defaultCurrency",
  "managedCurrency",

  "userType",
  "type",
  "accountType",
  "role",
  "isSystem",
  "systemType",

  "accountStatus",
  "status",
  "staffStatus",

  "isBlocked",
  "blocked",
  "isLoginDisabled",
  "hiddenFromTransfers",
  "hiddenFromUserSearch",
  "hiddenFromUserApp",
  "frozenUntil",

  "kycStatus",
  "kycLevel",

  "kyc",
  "profile",
  "address",
  "wallet",

  "kycVerified",
  "isKycVerified",

  "isDeleted",
  "deletedAt",
].join(" ");

function isInternalTransfer(tx) {
  return tx?.flow === INTERNAL_FLOW;
}

function isOutboundExternalPayout(tx) {
  return OUTBOUND_EXTERNAL_FLOWS.has(String(tx?.flow || ""));
}

function isInboundExternalCollection(tx) {
  return INBOUND_EXTERNAL_FLOWS.has(String(tx?.flow || ""));
}

function resolveFeesTreasuryMeta(tx) {
  // En simulation, la trésorerie fictive, toujours : l'environnement de simulation
  // n'a aucune trésorerie réelle, et un identifiant stocké n'y fait pas foi.
  const sandbox = tx?.mode === "sandbox";
  const treasurySystemType = normalizeTreasurySystemType(
    sandbox
      ? treasurySystemTypeForMode(tx?.treasurySystemType || DEFAULT_FEES_TREASURY_SYSTEM_TYPE, "sandbox")
      : tx?.treasurySystemType || DEFAULT_FEES_TREASURY_SYSTEM_TYPE
  );

  const treasuryUserId = String(
    (sandbox ? null : tx?.treasuryUserId) ||
      resolveTreasuryFromSystemType(treasurySystemType) ||
      ""
  ).trim();

  const treasuryLabel = String(
    tx?.treasuryLabel || DEFAULT_FEES_TREASURY_LABEL
  ).trim();

  if (!treasuryUserId) {
    throw createError(500, `Treasury introuvable pour ${treasurySystemType}`);
  }

  return {
    treasuryUserId,
    treasurySystemType,
    treasuryLabel,
  };
}

function getCorridorLock(tx) {
  return (
    tx?.metadata?.corridorLock ||
    tx?.meta?.corridorLock ||
    tx?.metadata?.extra?.corridorLock ||
    tx?.meta?.extra?.corridorLock ||
    null
  );
}

function getAuthedUserId(req) {
  return String(req.user?.id || req.user?._id || req.user?.userId || "").trim();
}

function normalizeStatus(status) {
  return String(status || "").trim().toLowerCase();
}

/**
 * Statuts depuis lesquels un payout sortant peut être confirmé PAR L'UTILISATEUR.
 * ============================================================================
 *
 * Cette liste est une POLITIQUE DE ROUTE : elle a le droit d'être plus stricte
 * que la machine à états, jamais plus permissive. `assertTransition` est appelée
 * juste après et tranche en dernier ressort.
 *
 * ── Le défaut qu'elle ferme (2026-09-03) ─────────────────────────────────
 *
 * L'ancienne liste était `["pending", "pending_review", "relaunch"]`, sans
 * appel à `assertTransition`. Elle divergeait de `ALLOWED` DANS LES DEUX SENS :
 *
 *   • `relaunch → confirmed` était autorisé ici et INTERDIT par la machine
 *     (`ALLOWED[relaunch]` = pending, processing, cancelled, failed). Une
 *     transaction relancée doit repasser par `pending` avant d'être confirmée ;
 *     la sauter contournait l'étape où la réserve est reconstituée — le statut
 *     `relaunch` est précisément celui au cœur du défaut de re-capture de
 *     réserve traité en `confirmTransaction.js:913-935`. Il est RETIRÉ.
 *
 *   • `processing → confirmed` est permis par la machine et refusé ici. On le
 *     GARDE refusé : un payout déjà remis au prestataire se confirme sur son
 *     rappel authentifié, pas à la main par l'utilisateur. Dériver mécaniquement
 *     de `ALLOWED` — la lettre de la recommandation R4 — aurait ouvert ce
 *     chemin. Une correction ne doit pas élargir un chemin d'argent.
 *
 * `test/confirmPolicyMatchesStateMachine.test.js` échoue si cette liste
 * réintroduit un statut que la machine refuse.
 */
// Depuis le 2026-11-04, plus aucun payout ne se confirme par cette route (voir
// `assertConfirmable`) : la constante reste la liste de référence des états
// d'où un payout peut avancer, épinglée sur la machine à états par les tests.
const PAYOUT_CONFIRMABLE_DEPUIS = Object.freeze(["pending"]);

function assertCorridorLockIsValid(tx) {
  const lock = getCorridorLock(tx);

  if (!lock || typeof lock !== "object") {
    throw createError(
      409,
      "Transaction sans verrou de corridor. Veuillez recréer la transaction."
    );
  }

  if (Number(lock.version || 0) !== 1) {
    throw createError(409, "Version du verrou de corridor non supportée.");
  }

  if (String(lock.flow || "") !== String(tx.flow || "")) {
    throw createError(
      409,
      "Le flow de la transaction ne correspond pas au verrou de corridor."
    );
  }

  const sourceCurrency =
    normalizeCurrency(tx.currencySource) ||
    normalizeCurrency(tx.senderCurrencySymbol) ||
    normalizeCurrency(tx.money?.source?.currency);

  const targetCurrency =
    normalizeCurrency(tx.currencyTarget) ||
    normalizeCurrency(tx.localCurrencySymbol) ||
    normalizeCurrency(tx.money?.target?.currency);

  const lockedSourceCurrency = normalizeCurrency(lock.sourceCurrency);
  const lockedTargetCurrency = normalizeCurrency(lock.targetCurrency);

  if (
    lockedSourceCurrency &&
    sourceCurrency &&
    lockedSourceCurrency !== sourceCurrency
  ) {
    throw createError(
      409,
      "La devise source de la transaction ne correspond pas au verrou de corridor."
    );
  }

  if (
    lockedTargetCurrency &&
    targetCurrency &&
    lockedTargetCurrency !== targetCurrency
  ) {
    throw createError(
      409,
      "La devise destination de la transaction ne correspond pas au verrou de corridor."
    );
  }

  const txTargetCountry = getCountryKey(tx.country);
  const lockTargetCountry = getCountryKey(lock.targetCountry);

  if (
    txTargetCountry &&
    lockTargetCountry &&
    txTargetCountry !== lockTargetCountry
  ) {
    throw createError(
      409,
      "Le pays destination de la transaction ne correspond pas au verrou de corridor."
    );
  }

  const expectedTargetCurrency = getCurrencyByCountry(lock.targetCountry);

  if (
    expectedTargetCurrency &&
    lockedTargetCurrency &&
    expectedTargetCurrency !== lockedTargetCurrency
  ) {
    throw createError(
      409,
      "La devise verrouillée ne correspond pas à la devise locale du pays destination."
    );
  }

  return lock;
}

function assertUserStillMatchesLock({
  user,
  expectedCountry,
  expectedCurrency,
  roleLabel,
  codePrefix,
}) {
  const profileLock = validatePaynovalUserProfile({
    user,
    requestedCountry: expectedCountry,
    requestedCurrency: expectedCurrency,
    roleLabel,
    codePrefix,
  });

  const currentCountry = getCountryKey(profileLock.country);
  const lockedCountry = getCountryKey(expectedCountry);

  if (!currentCountry || !lockedCountry || currentCountry !== lockedCountry) {
    throw createError(
      409,
      `Le pays actuel du compte ${roleLabel} ne correspond plus à la transaction.`
    );
  }

  const currentCurrency = normalizeCurrency(profileLock.currency);
  const lockedCurrency = normalizeCurrency(expectedCurrency);

  if (!currentCurrency || !lockedCurrency || currentCurrency !== lockedCurrency) {
    throw createError(
      409,
      `La devise actuelle du compte ${roleLabel} ne correspond plus à la transaction.`
    );
  }
}

async function assertCurrentProfilesStillMatchCorridor({ tx, lock, session }) {
  if (!User) {
    throw createError(500, "User model indisponible pour validation corridor");
  }

  if (isInternalTransfer(tx)) {
    const [senderUser, receiverUser] = await Promise.all([
      User.findById(tx.sender)
        .select(USER_CORRIDOR_SELECT)
        .lean()
        .session(session || null),

      User.findById(tx.receiver)
        .select(USER_CORRIDOR_SELECT)
        .lean()
        .session(session || null),
    ]);

    assertUserCanTransact(senderUser, {
      roleLabel: "expéditeur",
      codePrefix: "SENDER",
    });

    assertUserCanTransact(receiverUser, {
      roleLabel: "destinataire",
      codePrefix: "RECEIVER",
    });

    assertUserStillMatchesLock({
      user: senderUser,
      expectedCountry: lock.sourceCountry,
      expectedCurrency: lock.sourceCurrency,
      roleLabel: "expéditeur",
      codePrefix: "SENDER",
    });

    assertUserStillMatchesLock({
      user: receiverUser,
      expectedCountry: lock.targetCountry,
      expectedCurrency: lock.targetCurrency,
      roleLabel: "destinataire",
      codePrefix: "RECIPIENT",
    });

    return;
  }

  if (isOutboundExternalPayout(tx)) {
    const senderUser = await User.findById(tx.sender)
      .select(USER_CORRIDOR_SELECT)
      .lean()
      .session(session || null);

    assertUserCanTransact(senderUser, {
      roleLabel: "expéditeur",
      codePrefix: "SENDER",
    });

    assertUserStillMatchesLock({
      user: senderUser,
      expectedCountry: lock.sourceCountry,
      expectedCurrency: lock.sourceCurrency,
      roleLabel: "expéditeur",
      codePrefix: "SENDER",
    });
  }
}

function isAlreadyAutoCancelledOrFinal(tx) {
  const status = normalizeStatus(tx?.status);

  return (
    !!tx?.autoCancelledAt ||
    tx?.providerStatus === "AUTO_CANCELLED_EXPIRED" ||
    ["cancelled", "canceled", "failed", "refunded", "reversed"].includes(status)
  );
}

function isExpiredBeforeConfirmation(tx, now = new Date()) {
  if (!tx?.autoCancelAt) return false;

  const autoCancelDate = new Date(tx.autoCancelAt);
  if (!Number.isFinite(autoCancelDate.getTime())) return false;
  if (autoCancelDate > now) return false;

  return (
    !tx.confirmedAt &&
    !tx.executedAt &&
    tx.fundsCaptured !== true &&
    tx.beneficiaryCredited !== true
  );
}

/**
 * Les champs nécessaires à la confirmation. Un seul endroit : la phase de
 * contrôle et la phase transactionnelle doivent lire le même jeu de champs.
 */
const CONFIRM_SELECT = [
  "+userId",
  "+flow",
  "+provider",
  "+channel",
  "+providerStatus",
  "+providerReference",
  "+mode",
  "+securityAnswerHash",
  "+securityCode",

  "+amount",
  "+transactionFees",
  "+netAmount",
  "+senderCurrencySymbol",
  "+localCurrencySymbol",
  "+localAmount",
  "+currencySource",
  "+currencyTarget",
  "+money",

  "+receiver",
  "+receiverUserId",
  "+sender",
  "+createdBy",
  "+ownerUserId",
  "+user",

  "+feeSnapshot",
  "+attemptCount",
  "+lastAttemptAt",
  "+lockedUntil",
  "+status",
  "+exchangeRate",
  "+country",
  "+funds",
  "+recipientEmail",

  "+pricingSnapshot",
  "+treasuryRevenue",
  "+treasuryRevenueCredited",
  "+treasuryRevenueCreditedAt",
  "+treasuryUserId",
  "+treasurySystemType",
  "+treasuryLabel",

  "+fundsReserved",
  "+fundsCaptured",
  "+fundsCapturedAt",
  "+beneficiaryCredited",
  "+beneficiaryCreditedAt",
  "+reserveReleased",

  "+reference",
  "+confirmedAt",
  "+executedAt",
  "+completedAt",

  "+autoCancelAt",
  "+autoCancelledAt",
  "+autoCancelReason",
  "+autoCancelLockAt",
  "+autoCancelWorkerId",
  "+lastAutoCancelError",

  "+metadata",
  "+meta",
];

function loadConfirmTarget(transactionId, sessOpts) {
  return Transaction.findById(transactionId)
    .select(CONFIRM_SELECT)
    .session(sessOpts?.session || null);
}

/**
 * Toutes les vérifications d'état et d'autorisation, sans aucune écriture.
 *
 * Exécutées deux fois : hors transaction pour rejeter tôt, puis DANS la
 * transaction sur l'état lu sous session — c'est cette seconde exécution qui
 * fait autorité.
 */
function assertConfirmable({ req, tx, now, attempt = null }) {
  /**
   * L'IDENTITÉ D'ABORD (2026-12-24) : un tiers apprenait l'état d'une
   * transaction (annulée, expirée, bloquée) avant d'être refusé.
   */
  if (isInternalTransfer(tx) && String(tx.receiver) !== getAuthedUserId(req)) {
    throw createError(
      403,
      "Vous n’êtes pas le destinataire de cette transaction",
      { code: "NOT_TRANSACTION_RECIPIENT" }
    );
  }

  if (isAlreadyAutoCancelledOrFinal(tx)) {
    throw createError(
      410,
      "Cette transaction a déjà été annulée automatiquement ou n’est plus confirmable.",
      { code: "TRANSACTION_NOT_CONFIRMABLE" }
    );
  }

  if (isExpiredBeforeConfirmation(tx, now)) {
    throw createError(
      410,
      "Cette transaction a expiré. Elle sera annulée automatiquement.",
      { code: "TRANSACTION_EXPIRED" }
    );
  }

  if (!attempt) assertAttemptAllowed(tx, now);

  if (isInboundExternalCollection(tx)) {
    throw createError(
      409,
      "Cette transaction est pilotée par callback provider et ne se confirme pas manuellement."
    );
  }

  if (isInternalTransfer(tx)) {
    /**
     * EN REVUE (2026-12-24) : tant que l'équipe n'a pas décidé, personne ne
     * reçoit l'argent. Message neutre : ni « revue », ni motif — le
     * destinataire n'a pas à savoir que l'expéditeur est examiné.
     */
    if (normalizeStatus(tx.status) === "pending_review") {
      throw createError(
        409,
        "Ce transfert n’est pas encore disponible. Vous serez prévenu dès qu’il le sera.",
        { code: "TRANSACTION_NOT_READY" }
      );
    }

    // Bloquée dont le délai est passé : elle repasse par `pending` (l'essai la
    // rouvre), jamais de `locked` à `confirmed`.
    const from = normalizeStatus(tx.status) === "locked" ? "pending" : tx.status;
    if (from !== tx.status) assertTransition(tx.status, "pending");
    assertTransition(from, "confirmed");
  } else if (isOutboundExternalPayout(tx)) {
    /**
     * ⚠️ FERMÉ AU 2026-11-04. L'EXPÉDITEUR confirmait ici son propre transfert
     * vers un portefeuille ou une carte, avec une réponse… qu'il a lui-même
     * fixée. Un transfert vers un tiers se confirme désormais par le
     * DESTINATAIRE, via son lien (code SMS + réponse) :
     * `services/transferClaims/claimService.claim`. Un retrait vers soi n'a
     * rien à confirmer (il part à l'initiation).
     */
    throw createError(
      409,
      "Ce transfert se confirme par le destinataire, avec le lien reçu par SMS.",
      { code: "CONFIRM_BY_RECIPIENT_LINK" }
    );
  } else {
    throw createError(400, `Flow non supporté pour confirm: ${tx.flow}`);
  }
}

/**
 * Comparaison à temps constant de la réponse de sécurité. Aucune écriture.
 *
 * La logique de comparaison vit désormais dans `verifySecurityAnswerHash`
 * (shared/helpers.js), qui accepte à la fois le HMAC poivré des nouvelles
 * transactions et le sha256 nu des transactions déjà en attente. Un seul
 * endroit décide si une réponse est correcte — même principe que
 * `isValidInternalToken` pour les tokens internes.
 */
function securityAnswerMatches(tx, provided) {
  const storedHash =
    String(tx.securityAnswerHash || "") || String(tx.securityCode || "");

  if (!storedHash) {
    /**
     * Un retrait vers son propre instrument ne porte pas de question
     * (`exigeQuestionDeSecurite`, 2026-10-08) : il n'y a rien à confirmer par
     * réponse. Un refus métier explicite, pas une panne (500) — et aucune
     * réponse, même vide, n'est jamais acceptée à la place d'une empreinte.
     */
    if (isOutboundExternalPayout(tx)) {
      throw createError(409, "Cette opération ne se confirme pas par une réponse de sécurité.", {
        code: "SECURITY_CHALLENGE_ABSENT",
      });
    }

    throw createError(500, "securityAnswerHash manquant sur la transaction");
  }

  return verifySecurityAnswerHash(provided, storedHash);
}

/**
 * ══════════════════════════════════════════════════════════════════════════
 * ÉCHEC D'AUTHENTIFICATION — COMPTABILISÉ HORS DE TOUTE TRANSACTION
 * ══════════════════════════════════════════════════════════════════════════
 *
 * C'est le point le plus important de ce fichier.
 *
 * L'ancienne version incrémentait `attemptCount`, sauvegardait DANS la
 * transaction, puis levait une erreur. Or lever une erreur annule la
 * transaction : l'incrément partait avec elle. Le compteur ne montait jamais,
 * `lockedUntil` n'était jamais posé, et le verrouillage après
 * MAX_CONFIRM_ATTEMPTS essais ne se déclenchait tout simplement pas. La
 * réponse de sécurité d'un virement était devenue devinable à volonté.
 *
 * Un compteur d'échecs n'appartient pas au mouvement financier : c'est une
 * trace de sécurité, et elle doit survivre à l'annulation de l'opération qui
 * l'a produite. Stripe, PayPal et Wise procèdent tous ainsi — les compteurs
 * de tentatives et les verrous sont écrits hors du périmètre transactionnel.
 *
 * Depuis le 2026-12-24, l'essai est de surcroît compté AVANT la comparaison,
 * par une mise à jour conditionnelle : `shared/confirmAttempts.js`.
 */
async function reserveAttempt({ tx, now }) {
  const plan = planAttempt(tx, now);
  const { filter, update } = reserveAttemptUpdate(tx, plan, now);
  const reserved = await Transaction.findOneAndUpdate(filter, update, { returnDocument: "after" });

  if (!reserved) {
    throw createError(409, "Une confirmation est déjà en cours. Réessayez dans un instant.", {
      code: "CONFIRMATION_IN_PROGRESS",
    });
  }

  return plan;
}

/** Bloqué, ou plus aucun essai : refus AVANT toute vérification. */
function assertAttemptAllowed(tx, now) {
  const plan = planAttempt(tx, now);
  if (!plan.blocked) return;

  if (plan.blocked === BLOCKS.EXHAUSTED) throw attemptsExhausted();

  // Fin du blocage transmise À PART (2026-12-22) : l'app l'affiche dans sa
  // langue et à son heure locale ; le texte français reste pour le journal.
  throw createError(
    423,
    `Transaction bloquée, réessayez après ${plan.lockedUntil.toLocaleTimeString("fr-FR")}`,
    { code: "TRANSACTION_LOCKED", lockedUntil: plan.lockedUntil, attemptsLeft: 0 }
  );
}

function attemptsExhausted() {
  return createError(
    423,
    "Trop de réponses incorrectes : ce virement ne peut plus être confirmé. L’expéditeur peut l’annuler et le refaire.",
    { code: "TRANSACTION_ATTEMPTS_EXHAUSTED", lockedUntil: null, attemptsLeft: 0 }
  );
}

/** L'essai réservé était mauvais : le dire, et bloquer si la série est finie. */
async function rejectAttempt({ transactionId, plan }) {
  if (plan.attemptsLeft > 0) {
    throw createError(401, `Réponse incorrecte. Il vous reste ${plan.attemptsLeft} essai(s).`, {
      // `code` : une mauvaise réponse se distingue d'une session expirée (pas de
      // rafraîchissement + rejeu qui brûlerait un second essai).
      code: "SECURITY_ANSWER_INVALID",
      attemptsLeft: plan.attemptsLeft,
    });
  }

  // `attemptCount` dans le filtre : une seule requête pose le blocage et prévient.
  const locked = await Transaction.findOneAndUpdate(
    { _id: transactionId, status: "pending", attemptCount: plan.next },
    { $set: { status: "locked", providerStatus: "LOCKED_TOO_MANY_ATTEMPTS" } },
    { returnDocument: "after" }
  );

  if (locked) {
    await notifyTransactionEvent(locked, "locked", null, locked.senderCurrencySymbol, {
      // Une notification par série : la seconde ne doit pas passer pour un doublon.
      scope: `attempts-${plan.next}`,
    });
  }

  if (plan.next >= MAX_TOTAL_ATTEMPTS) throw attemptsExhausted();

  throw createError(423, `Réponse incorrecte. Transaction bloquée ${LOCK_MINUTES} min.`, {
    code: "TRANSACTION_LOCKED",
    lockedUntil: plan.lockedUntil,
    attemptsLeft: 0,
  });
}

/** Bonne réponse, mais le virement n'a pas abouti pour une autre raison : l'essai est rendu. */
async function giveBackAttempt({ transactionId, plan }) {
  try {
    await Transaction.updateOne(
      { _id: transactionId, status: "pending", attemptCount: plan.next },
      { $set: { attemptCount: plan.used, lockedUntil: null } }
    );
  } catch (err) {
    logger.warn("[confirm] essai non rendu", { transactionId: String(transactionId), message: err?.message });
  }
}

async function confirmController(req, res, next) {
  const session = await startTxSession();
  let acceptedAttempt = null;

  try {
    const { transactionId, securityAnswer, securityCode } = req.body || {};
    const provided = sanitize(securityAnswer || securityCode || "");

    if (!transactionId) {
      throw createError(400, "transactionId requis");
    }

    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw createError(401, "Token manquant");
    }

    const now = new Date();

    /**
     * ════════════════════════════════════════════════════════════════════
     * PHASE 1 — CONTRÔLE D'ACCÈS. HORS TRANSACTION, PAR NÉCESSITÉ.
     * ════════════════════════════════════════════════════════════════════
     *
     * Hors transaction parce que le seul effet de bord possible ici est
     * l'enregistrement d'un échec, et qu'il doit précisément SURVIVRE à
     * l'annulation (voir `reserveAttempt`).
     */
    const preview = await loadConfirmTarget(transactionId, null);

    if (!preview) {
      throw createError(404, "Transaction introuvable");
    }

    // Une transaction sandbox se confirme EXACTEMENT comme une réelle : même
    // réponse de sécurité, mêmes tentatives comptées (2026-10-06).
    if (!provided) {
      throw createError(400, "securityAnswer est requis");
    }

    assertConfirmable({ req, tx: preview, now });

    // L'essai est RÉSERVÉ avant d'être jugé (`shared/confirmAttempts.js`).
    const attempt = await reserveAttempt({ tx: preview, now });

    if (!securityAnswerMatches(preview, provided)) {
      await rejectAttempt({ transactionId: preview._id, plan: attempt });
    }
    acceptedAttempt = { transactionId: preview._id, plan: attempt };

    /**
     * ════════════════════════════════════════════════════════════════════
     * PHASE 2 — UNITÉ DE TRAVAIL. REJOUABLE DE BOUT EN BOUT.
     * ════════════════════════════════════════════════════════════════════
     *
     * Relecture sous session, revalidation de tout ce qui a été vérifié en
     * phase 1, puis le mouvement financier. Aucun appel réseau, aucune
     * réponse HTTP, aucun effet de bord non annulable : le pilote peut
     * réexécuter ce corps autant de fois que Mongo le demande.
     */
    const outcome = await runInTransaction(session, async (sess) => {
      const sessOpts = maybeSessionOpts(sess);

      const tx = await loadConfirmTarget(transactionId, sessOpts);

      if (!tx) {
        throw createError(404, "Transaction introuvable");
      }

      // `attempt` : cette requête détient l'essai, son propre délai ne la bloque pas.
      assertConfirmable({ req, tx, now, attempt });

      /**
       * Revérification de la réponse de sécurité sur l'état lu sous session :
       * elle ferme la fenêtre entre la lecture de la phase 1 et celle-ci. Pas
       * d'incrément de compteur ici — l'échec a déjà été comptabilisé, et un
       * compteur incrémenté dans la transaction serait annulé avec elle.
       */
      if (!securityAnswerMatches(tx, provided)) {
        throw createError(401, "Réponse incorrecte.", { code: "SECURITY_ANSWER_INVALID" });
      }

      const corridorLock = assertCorridorLockIsValid(tx);

      await assertCurrentProfilesStillMatchCorridor({
        tx,
        lock: corridorLock,
        session: sessOpts.session || null,
      });

      tx.attemptCount = 0;
      tx.lastAttemptAt = null;
      tx.lockedUntil = null;

      const grossSource = round2(toFloat(tx.amount));
      const targetAmount = round2(toFloat(tx.localAmount));

      const sourceCurrency =
        normalizeCurrency(tx.senderCurrencySymbol) ||
        normalizeCurrency(tx.currencySource) ||
        normalizeCurrency(tx.money?.source?.currency);

      const targetCurrency =
        normalizeCurrency(tx.localCurrencySymbol) ||
        normalizeCurrency(tx.currencyTarget) ||
        normalizeCurrency(tx.money?.target?.currency);

      if (!Number.isFinite(grossSource) || grossSource <= 0) {
        throw createError(409, "Montant source invalide");
      }

      if (!Number.isFinite(targetAmount) || targetAmount <= 0) {
        throw createError(409, "Montant destination invalide");
      }

      if (!sourceCurrency) {
        throw createError(409, "Devise source invalide");
      }

      if (!targetCurrency) {
        throw createError(409, "Devise destination invalide");
      }

      if (!tx.fundsReserved) {
        throw createError(409, "Fonds non réservés sur cette transaction");
      }

      /**
       * ⚠️ CORRECTIF. `fundsReserved` dit qu'une réserve a été posée un jour, pas
       * qu'elle est encore là. L'annulation pose `reserveReleased = true` sans
       * jamais remettre `fundsReserved` à `false` — les deux drapeaux coexistent
       * donc sur une transaction annulée.
       *
       * Or `relaunch` est un statut explicitement confirmable pour un payout
       * sortant (voir `assertConfirmable`). Une transaction annulée puis relancée
       * franchissait la garde ci-dessus et appelait `captureSenderReserve`.
       * `TxWalletBalance.captureReserve` ne vérifie que `reservedAmount >= n` sur
       * le portefeuille — pas l'origine de cette réserve : la capture consommait
       * donc la réserve D'UNE AUTRE transaction en attente du même expéditeur,
       * dès lors qu'elle était suffisante. Le second virement se retrouvait sans
       * provision, et l'échec ne se manifestait qu'à sa propre confirmation.
       *
       * Une réserve libérée doit être reposée, pas re-capturée.
       */
      if (tx.reserveReleased) {
        throw createError(
          409,
          "La réserve de cette transaction a déjà été libérée. Elle doit être réinitiée, pas confirmée."
        );
      }

      if (!tx.fundsCaptured) {
        await captureSenderReserve({
          transaction: tx,
          senderId: tx.sender,
          amount: grossSource,
          currency: sourceCurrency,
          session: sess,
        });

        tx.fundsCaptured = true;
        tx.fundsCapturedAt = new Date();
        tx.providerStatus = "FUNDS_CAPTURED";
      }

      if (isInternalTransfer(tx)) {
        if (!tx.beneficiaryCredited) {
          await creditReceiverFunds({
            transaction: tx,
            receiverId: tx.receiver,
            amount: targetAmount,
            currency: targetCurrency,
            session: sess,
          });

          tx.beneficiaryCredited = true;
          tx.beneficiaryCreditedAt = new Date();
          tx.providerStatus = "BENEFICIARY_CREDITED";
        }

        if (!tx.treasuryRevenueCredited) {
          const treasuryMeta = resolveFeesTreasuryMeta(tx);

          const creditResult = await creditTreasuryRevenue({
            transaction: tx,
            pricingSnapshot: tx.pricingSnapshot || {},
            treasurySystemType: treasuryMeta.treasurySystemType,
            treasuryLabel: treasuryMeta.treasuryLabel,
            session: sess,
          });

          tx.treasuryRevenue = creditResult?.treasuryRevenue || null;
          tx.treasuryRevenueCredited = true;
          tx.treasuryRevenueCreditedAt = new Date();
          tx.treasuryUserId = treasuryMeta.treasuryUserId;
          tx.treasurySystemType = treasuryMeta.treasurySystemType;
          tx.treasuryLabel = treasuryMeta.treasuryLabel;
          tx.providerStatus = "TREASURY_REVENUE_CREDITED";
        }

        tx.status = "confirmed";
        tx.confirmedAt = now;
        tx.executedAt = now;
        tx.providerStatus = "SUCCESS";

        await tx.save(sessOpts);
        await notifyTransactionEvent(tx, "confirmed", sess, sourceCurrency);

        /**
         * Événement de domaine, SOUS LA MÊME SESSION que la confirmation.
         * Voir l'en-tête de `services/events/publisher.js` : publier après le
         * commit rétablirait la double écriture, et un virement confirmé
         * pourrait échapper définitivement à la surveillance.
         */
        await publishDomainEvent(
          {
            name: "transaction.confirmed.v1",
            aggregateId: String(tx._id),
            occurredAt: tx.confirmedAt || new Date(),
            payload: {
              transactionId: String(tx._id),
              reference: tx.reference || "",
              flow: tx.flow || "",
              rail: String(tx.rail || tx.provider || "paynoval"),
              provider: String(tx.provider || "paynoval"),
              senderId: String(tx.sender || ""),
              receiverId: String(tx.receiver || ""),
              amount: Number(tx.amountSource ?? tx.amount ?? 0),
              currency: String(sourceCurrency || tx.currencySource || ""),
              confirmedAt: (tx.confirmedAt || new Date()).toISOString(),
              mode: String(tx.mode || ""),
            },
          },
          sess
        );

        /**
         * PARRAINAGE — mise en file dans LA MÊME transaction que la
         * confirmation. L'événement est donc solidaire du mouvement : s'il est
         * annulé, l'événement disparaît avec lui ; s'il est validé,
         * l'événement est acquis et le worker le livrera avec réessais.
         *
         * L'argument s'appelait `sessionOpts` — un identifiant qui n'existe
         * nulle part dans ce fichier. En mode strict, l'évaluation de l'objet
         * levait donc une ReferenceError AVANT même l'appel, aussitôt avalée
         * par le `catch` ci-dessous et transformée en un champ `referralSync`
         * d'apparence anodine dans la réponse. Résultat : plus aucun événement
         * de parrainage n'était mis en file, et rien ne le signalait. L'échec se
         * dit désormais dans le journal, plus dans la réponse au client.
         */
        try {
          /**
           * ══════════════════════════════════════════════════════════════════
           * LE PARRAINAGE PASSE PAR LE BUS DEPUIS LE 2026-09-10
           * ══════════════════════════════════════════════════════════════════
           *
           * `enqueueReferralActivityEvent` écrivait dans `outboxes` avec
           * `service: "referral"`, file privée drainée par
           * `referralOutboxWorker`. L'événement passe désormais par le bus
           * partagé, consommé par `services/referral/referralConsumer.js`.
           *
           * ⚠️ LA GARANTIE EST IDENTIQUE, ET C'EST LE POINT : l'écriture reste
           * SOUS `sess`, donc dans la même transaction que la confirmation
           * financière. L'équivalence tient toujours —
           *
           *     la transaction est confirmée  ⟺  l'événement existe
           *
           * — et la livraison reste au moins une fois, l'exactitude étant
           * portée par le registre d'idempotence du principal
           * (`ReferralPayout`), pas par le transport.
           *
           * ⚠️ L'ANCIEN WORKER TOURNE TOUJOURS, et il le doit : il draine le
           * reliquat de l'outbox. Cesser de PRODUIRE dans une file n'autorise
           * pas à cesser de la CONSOMMER — les entrées déjà en attente
           * seraient perdues, et chacune est un bonus dû à quelqu'un. Il sera
           * retiré quand la file sera vide et le sera restée.
           */
          const refereeId = String(tx?.userId || tx?.sender || "").trim();

          // Pas de parrainage en simulation : une prime serait payée en argent
          // réel (`utils/accountMode.isReferralEligibleMode`).
          if (refereeId && isReferralEligibleMode(tx?.mode)) {
            await publishDomainEvent(
              {
                name: "referral.activity.confirmed.v1",
                aggregateId: String(tx._id),
                occurredAt: tx.confirmedAt || new Date(),
                payload: {
                  refereeId,
                  triggerTxId: String(tx._id),
                  reference: String(tx.reference || ""),
                  flow: String(tx.flow || ""),
                  confirmedAt: (tx.confirmedAt || new Date()).toISOString(),
                  /**
                   * Corrélation bout en bout (invariant 11). Dérivée de
                   * l'identifiant de transaction : STABLE d'un rejeu à l'autre,
                   * là où un aléatoire produirait une corrélation différente
                   * pour le même fait.
                   */
                  correlationId: `referral-${String(tx._id)}`,
                },
              },
              sess
            );
          }
        } catch (refErr) {
          /**
           * Le rejeu impose la prudence : si l'on avale l'erreur ici alors que
           * Mongo signalait un conflit d'écriture, on valide une transaction
           * dont la mise en file a échoué. On ne rattrape donc que ce qui est
           * réellement propre au parrainage, et l'on laisse remonter tout ce
           * qui relève de la transaction elle-même.
           */
          if (isTransactionLevelError(refErr)) throw refErr;

          logger.error?.("[TX-CORE][CONFIRM] parrainage non mis en file", {
            transactionId: String(tx._id),
            message: refErr?.message,
            consequence: "la prime éventuelle de ce transfert ne sera pas calculée",
          });
        }

        return {
          statusCode: 200,
          body: {
            success: true,
            transactionId: tx._id.toString(),
            reference: tx.reference,
            flow: tx.flow,
            status: tx.status,
            providerStatus: tx.providerStatus,
            credited: targetAmount,
            currencyCredited: targetCurrency,
            fundsCaptured: !!tx.fundsCaptured,
            beneficiaryCredited: !!tx.beneficiaryCredited,
            autoCancelAt: tx.autoCancelAt || null,
          },
        };
      }

      tx.status = "processing";
      tx.providerStatus = tx.providerReference
        ? "PROVIDER_SUBMITTED"
        : "CONFIRMED_BY_USER_PENDING_PROVIDER";

      await tx.save(sessOpts);
      await notifyTransactionEvent(tx, "processing", sess, sourceCurrency);

      return {
        statusCode: 202,
        body: {
          success: true,
          transactionId: tx._id.toString(),
          reference: tx.reference,
          flow: tx.flow,
          status: tx.status,
          providerStatus: tx.providerStatus,
          fundsCaptured: !!tx.fundsCaptured,
          beneficiaryCredited: !!tx.beneficiaryCredited,
          autoCancelAt: tx.autoCancelAt || null,
          message:
            "Transaction confirmée côté utilisateur et en attente du provider.",
        },
      };
    });

    /**
     * MESURE APRÈS LE COMMIT, UNE FOIS (2026-12-24). Elle vivait dans
     * `assertConfirmable`, exécutée deux fois et AVANT la réponse de sécurité :
     * une mauvaise réponse comptait une confirmation, une bonne en comptait deux.
     */
    getTxMetrics().observeTransactionDoc(preview, "confirmed");

    /** PHASE 3 — la réponse, une seule fois, après le commit. */
    return res.status(outcome.statusCode).json(outcome.body);
  } catch (err) {
    await safeAbort(session);
    if (acceptedAttempt) await giveBackAttempt(acceptedAttempt);
    next(err);
  } finally {
    await safeEndSession(session);
  }
}

module.exports = { confirmController, PAYOUT_CONFIRMABLE_DEPUIS };
