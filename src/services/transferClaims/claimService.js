"use strict";

/**
 * ============================================================================
 * RÉCLAMATION D'UN TRANSFERT PAR SON DESTINATAIRE — SERVICE (2026-11-04)
 * ============================================================================
 *
 * Règles : `claimRules.js`. Ici, ce qui touche la base et le prestataire.
 *
 * L'ARGENT NE BOUGE QU'À UN SEUL ENDROIT : `release()`, après les deux preuves
 * (code SMS + réponse), et seulement si la transaction est encore `pending`.
 * Il appelle `submitExternalExecution`, le chemin unique vers le prestataire —
 * aucune seconde façon de verser n'est créée ici.
 *
 * Défenses :
 *   - le lien est à usage unique : le passage `open → claimed` est une mise à
 *     jour CONDITIONNELLE ; deux soumissions simultanées n'en gagnent qu'une ;
 *   - chaque essai (réponse OU code) est compté AVANT d'être jugé, par une mise
 *     à jour conditionnelle HORS de toute transaction (un échec ne s'annule pas
 *     avec elle), et le troisième échec bloque le lien et prévient l'expéditeur ;
 *   - le code part dans le SMS du lien et vit aussi longtemps que lui
 *     (décision de l'utilisateur, 2026-12-27) ; un code DEMANDÉ depuis la page,
 *     en secours, expire en 10 minutes et ses envois sont bornés (cinq, une
 *     minute d'écart) ;
 *   - le jeton, le code et la réponse ne sont jamais journalisés ni renvoyés ;
 *   - le destinataire ne voit que le prénom de l'expéditeur, le montant reçu et
 *     les quatre derniers chiffres de la destination.
 */

const mongoose = require("mongoose");
const createError = require("http-errors");

const runtime = require("../transactions/shared/runtime");
const { hashSecurityAnswer, verifySecurityAnswerHash } = require("../transactions/shared/helpers");
const logger = require("../../utils/logger");
const rules = require("./claimRules");
const sms = require("./claimSms");
const identityRules = require("./recipientIdentityRules");
const { IDENTITY_STATUSES } = identityRules;

const { CLAIM_STATUSES, CLAIM_MESSAGES, CLAIM_HTTP_STATUS } = rules;

function ClaimModel() {
  return require("../../models/TransferClaim")(runtime.txConn);
}

/**
 * Refus destiné au client : phrase et code viennent de listes fermées. `expose`
 * est posé car `http-errors` cache toute erreur 5xx, et `errorHandler` retirait
 * alors le code : l'app ne pouvait pas dire que le SMS avait échoué (2026-12-26).
 */
function claimError(code, extra = {}) {
  return createError(CLAIM_HTTP_STATUS[code] || 400, CLAIM_MESSAGES[code] || code, { code, expose: true, ...extra });
}

const TX_FIELDS =
  "+securityAnswerHash +securityCode status flow mode sender senderName amount amountTarget currencyTarget " +
  "localCurrencySymbol senderCurrencySymbol securityQuestion meta reference autoCancelAt nameDestinataire";

function decToNumber(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value?.toString?.() ?? value);
  return Number.isFinite(n) ? n : null;
}

/** Le lien, d'après son jeton. Jeton mal formé : comme un lien inconnu. */
async function loadClaim(token, { withSecrets = false } = {}) {
  if (!rules.isWellFormedToken(token)) return null;
  const query = ClaimModel().findOne({ tokenHash: rules.hashClaimToken(token) });
  if (withSecrets) query.select("+otpHash +linkCodeHash +sandboxOtp +recipientPhoneE164");
  return query.lean();
}

async function loadTx(claim) {
  return runtime.Transaction.findById(claim.transaction).select(TX_FIELDS).lean();
}

/** Destination, réduite à ce qui permet au destinataire de la reconnaître. */
function describeDestination(tx, claim) {
  const recipient = tx?.meta?.externalRecipient || {};
  if (tx.flow === "PAYNOVAL_TO_CARD_PAYOUT") {
    const last4 = String(recipient.maskedCardNumber || "").replace(/\D/g, "").slice(-4);
    return { kind: "card", last4: last4 || null };
  }
  return {
    kind: "mobilemoney",
    operator: recipient.operator ? String(recipient.operator).toLowerCase() : null,
    last4: claim.recipientPhoneLast4 || null,
  };
}

/* ------------------------------------------------------------- création */

/**
 * Crée le lien d'un transfert vers un tiers, DANS la transaction Mongo qui
 * réserve les fonds : pas de lien sans réserve, pas de réserve sans lien.
 * Rend le jeton en clair — à envoyer, jamais à stocker.
 */
async function createClaim({ tx, recipientPhoneE164, session = null, identity = null }) {
  const phone = String(recipientPhoneE164 || "");
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
    throw createError(400, "Numéro du destinataire invalide.", { code: "RECIPIENT_PHONE_INVALID" });
  }
  if (!tx?.autoCancelAt) {
    throw createError(500, "Échéance du transfert absente : aucun lien sans expiration.");
  }

  const token = rules.newClaimToken();
  await ClaimModel().create(
    [
      {
        transaction: tx._id,
        mode: tx.mode,
        sender: tx.sender,
        tokenHash: rules.hashClaimToken(token),
        recipientPhoneE164: phone,
        recipientPhoneLast4: rules.phoneLast4(phone),
        expiresAt: tx.autoCancelAt,
        identityCheck: identity?.required
          ? { required: true, reason: identity.reason || null, status: IDENTITY_STATUSES.REQUIRED }
          : { required: false, reason: null, status: IDENTITY_STATUSES.NOT_REQUIRED },
      },
    ],
    session ? { session } : undefined
  );
  return token;
}

/**
 * L'échec est GARDÉ : l'expéditeur le voit et renvoie le lien. Un renvoi raté
 * efface aussi l'ancien « envoyé », car son lien vient d'être remplacé.
 */
async function markLinkNotSent(transactionId) {
  try {
    await ClaimModel().updateOne(
      { transaction: transactionId },
      { $set: { linkSmsSentAt: null, linkSmsFailedAt: new Date() } }
    );
  } catch (err) {
    logger.error("[claim] échec du lien non enregistré — CONSÉQUENCE : l'expéditeur ne sera pas prévenu", {
      transactionId: String(transactionId),
      message: err?.message,
    });
  }
}

/**
 * État du lien pour l'expéditeur d'un transfert en attente, sinon `null`.
 * Ne lève jamais : lire une transaction ne dépend pas de cette information.
 */
async function claimLinkFor(tx) {
  if (tx?.status !== "pending" || tx?.providerStatus !== "AWAITING_RECIPIENT_CLAIM") return null;
  try {
    const claim = await ClaimModel().findOne({ transaction: tx._id, sender: tx.sender }).lean();
    return rules.claimLinkView({ claim });
  } catch (err) {
    logger.error("[claim] état du lien illisible — CONSÉQUENCE : l'expéditeur ne sait pas si le SMS est parti", {
      transactionId: String(tx._id),
      message: err?.message,
    });
    return null;
  }
}

/**
 * Tire le code du SMS et en garde l'EMPREINTE avant l'envoi : un code reçu est
 * toujours un code reconnu. Écriture ratée ⇒ rien ne part. Simulation : aucun
 * SMS, le code reste celui que la page affiche (`requestCode`).
 */
async function prepareLinkCode(tx) {
  if (tx.mode === "sandbox") return null;
  const linkCode = rules.newOtp();
  const stored = await ClaimModel().updateOne(
    { transaction: tx._id, status: CLAIM_STATUSES.OPEN },
    { $set: { linkCodeHash: hashSecurityAnswer(linkCode), linkCodeSentAt: null } }
  );
  if (!stored?.modifiedCount) throw claimError("CLAIM_CLOSED");
  return linkCode;
}

/**
 * Envoie le lien ET son code, dans un seul SMS, après le commit. Un échec est
 * journalisé : l'expéditeur peut le renvoyer.
 */
async function sendLinkAfterCommit({ tx, token, recipientPhoneE164, senderName }) {
  try {
    const out = await sms.sendClaimLink({
      mode: tx.mode,
      phoneE164: recipientPhoneE164,
      token,
      code: await prepareLinkCode(tx),
      senderFirstName: rules.firstNameOf(senderName),
      amountLabel: `${decToNumber(tx.amountTarget) ?? ""} ${tx.currencyTarget || tx.localCurrencySymbol || ""}`.trim(),
    });
    if (out?.sent) {
      const sentAt = new Date();
      // Seul le backend, qui compose le SMS, sait si le code y figure : sans sa
      // confirmation (ancienne version), la page garde « Envoyer le code ».
      const codeIncluded = out.codeIncluded === true;
      await ClaimModel().updateOne(
        { transaction: tx._id },
        { $set: { linkSmsSentAt: sentAt, linkSmsFailedAt: null, linkCodeSentAt: codeIncluded ? sentAt : null } }
      );
      if (!codeIncluded) {
        logger.warn("[claim] SMS du lien parti INCOMPLET (sans ses six chiffres) — CONSÉQUENCE : le destinataire doit demander un second SMS", {
          transactionId: String(tx._id),
          action: "mettre à jour paynoval-backend",
        });
      }
    }
    return out;
  } catch (err) {
    logger.error("[claim] lien NON envoyé au destinataire", {
      transactionId: String(tx._id),
      errorCode: err?.code,
      consequence: "le destinataire ne peut pas réclamer tant que le lien n'est pas renvoyé",
    });
    await markLinkNotSent(tx._id);
    return { sent: false, reason: err?.code || "SMS_FAILED" };
  }
}

/* ------------------------------------------------------- côté destinataire */

/** Ce que voit le destinataire en ouvrant le lien. */
async function inspect(token, { now = Date.now() } = {}) {
  const claim = await loadClaim(token);
  if (!claim) throw claimError("CLAIM_NOT_FOUND");
  const tx = await loadTx(claim);
  const blocker = rules.claimBlocker({ claim, txStatus: tx?.status, now });

  return {
    status: blocker ? "closed" : "open",
    reason: blocker || null,
    message: blocker ? CLAIM_MESSAGES[blocker] : null,
    senderFirstName: rules.firstNameOf(tx?.senderName || tx?.meta?.senderName),
    amount: decToNumber(tx?.amountTarget),
    currency: tx?.currencyTarget || tx?.localCurrencySymbol || null,
    destination: tx ? describeDestination(tx, claim) : null,
    // La question n'est montrée que tant que le lien est utilisable.
    securityQuestion: blocker ? null : tx?.securityQuestion || null,
    phoneLast4: claim.recipientPhoneLast4 || null,
    // Le code est-il dans le SMS du lien ? La page saute alors son envoi.
    codeInLinkSms: Boolean(claim.linkCodeSentAt),
    expiresAt: claim.expiresAt,
    attemptsLeft: Math.max(0, rules.MAX_FAILED_ATTEMPTS - Number(claim.failedAttempts || 0)),
    sandbox: claim.mode === "sandbox",
    identity: {
      required: claim.identityCheck?.required === true,
      status: claim.identityCheck?.status || IDENTITY_STATUSES.NOT_REQUIRED,
      proofsVerified: Boolean(claim.proofsVerifiedAt),
    },
  };
}

/**
 * Envoie un code SMS au numéro du destinataire (et à lui seul). SECOURS depuis
 * le 2026-12-27 : le code arrive avec le lien. Les deux codes sont acceptés,
 * demander celui-ci n'invalide pas celui du premier SMS.
 */
async function requestCode(token, { now = Date.now() } = {}) {
  const claim = await loadClaim(token, { withSecrets: true });
  if (!claim) throw claimError("CLAIM_NOT_FOUND");
  const tx = await loadTx(claim);

  const blocker = rules.claimBlocker({ claim, txStatus: tx?.status, now }) || rules.otpSendBlocker({ claim, now });
  if (blocker) throw claimError(blocker);

  const code = rules.newOtp();
  const sandbox = claim.mode === "sandbox";

  /**
   * Compteur et délai posés AVANT l'envoi, par une mise à jour conditionnelle
   * sur l'état lu : deux demandes simultanées ne partent pas toutes les deux.
   */
  const updated = await ClaimModel().updateOne(
    { _id: claim._id, status: CLAIM_STATUSES.OPEN, otpSendCount: Number(claim.otpSendCount || 0) },
    {
      $set: {
        otpHash: hashSecurityAnswer(code),
        otpExpiresAt: new Date(now + rules.OTP_TTL_MS),
        otpLastSentAt: new Date(now),
        sandboxOtp: sandbox ? code : null,
      },
      $inc: { otpSendCount: 1 },
    }
  );
  if (!updated.modifiedCount) throw claimError("OTP_COOLDOWN");

  await sms.sendClaimCode({ mode: claim.mode, phoneE164: claim.recipientPhoneE164, code });

  return {
    sent: !sandbox,
    phoneLast4: claim.recipientPhoneLast4 || null,
    expiresInSeconds: rules.OTP_TTL_MS / 1000,
    // SIMULATION SEULEMENT : aucun SMS ne part, le code est montré à l'écran.
    ...(sandbox ? { sandboxCode: code } : {}),
  };
}

/**
 * RÉSERVE un essai AVANT de juger les preuves (2026-12-24). L'échec était compté
 * après la comparaison : des requêtes parallèles obtenaient autant de réponses
 * qu'elles étaient nombreuses, bien au-delà des trois essais. Une mise à jour
 * conditionnelle sur le compteur lu n'en laisse passer qu'une à la fois.
 * Rend le numéro de cet essai.
 */
async function reserveAttempt(claim) {
  const used = Number(claim.failedAttempts || 0);
  if (used >= rules.MAX_FAILED_ATTEMPTS) throw claimError("CLAIM_LOCKED");

  const out = await ClaimModel().updateOne(
    { _id: claim._id, status: CLAIM_STATUSES.OPEN, failedAttempts: used === 0 ? { $in: [0, null] } : used },
    { $set: { failedAttempts: used + 1 } }
  );
  if (!out.modifiedCount) throw claimError("CLAIM_BUSY");
  return used + 1;
}

/** Les preuves étaient bonnes : l'essai réservé n'est pas un échec. */
async function giveBackAttempt(claim, attempt) {
  await ClaimModel().updateOne({ _id: claim._id, failedAttempts: attempt }, { $set: { failedAttempts: attempt - 1 } });
}

async function notifySender(tx, event) {
  try {
    const { notifyTransactionEvent } = require("../transactions/transactionNotificationService");
    await notifyTransactionEvent(tx, event, null, tx?.senderCurrencySymbol);
  } catch (err) {
    logger.error("[claim] expéditeur NON prévenu", { transactionId: String(tx?._id || ""), event, message: err?.message });
  }
}

/**
 * L'essai réservé était mauvais. Au dernier permis (`MAX_FAILED_ATTEMPTS`,
 * trois), le lien se bloque et l'expéditeur est prévenu. Rend les essais restants.
 */
async function registerFailure(claim, tx, attempt) {
  if (attempt < rules.MAX_FAILED_ATTEMPTS) return rules.MAX_FAILED_ATTEMPTS - attempt;

  const locked = await ClaimModel().updateOne(
    { _id: claim._id, status: CLAIM_STATUSES.OPEN },
    { $set: { status: CLAIM_STATUSES.LOCKED, lockedAt: new Date() } }
  );
  if (locked.modifiedCount) {
    logger.warn("[claim] lien BLOQUÉ après trop d'essais", { transactionId: String(claim.transaction) });
    await notifySender(tx, "claim_locked");
  }
  return 0;
}

/**
 * Le code du SMS du lien (vit avec le lien, dont l'échéance est contrôlée par
 * `claimBlocker`) ou celui demandé depuis la page (dix minutes).
 */
function codeMatches({ claim, code, now }) {
  if (!rules.isWellFormedOtp(code)) return false;
  const typed = String(code);
  if (claim.linkCodeHash && verifySecurityAnswerHash(typed, claim.linkCodeHash)) return true;
  return !rules.otpExpired({ claim, now }) && verifySecurityAnswerHash(typed, claim.otpHash);
}

/** Vérifie les deux preuves, sans rien écrire. */
function proofsMatch({ claim, tx, answer, code, now }) {
  const codeOk = codeMatches({ claim, code, now });
  const storedAnswer = String(tx?.securityAnswerHash || "") || String(tx?.securityCode || "");
  const answerOk = Boolean(storedAnswer) && verifySecurityAnswerHash(String(answer || ""), storedAnswer);
  // Les deux sont évaluées : la réponse ne révèle pas laquelle des deux est fausse.
  return codeOk && answerOk;
}

/**
 * Libère le versement : le SEUL endroit où l'argent part vers le prestataire.
 * Relit la transaction et exige l'état posé par le verrou de `claim` : une
 * annulation passée entre-temps arrête tout ici.
 */
async function release(transactionId) {
  const current = await runtime.Transaction.findById(transactionId).select("status providerStatus").lean();
  if (current?.status !== "processing" || current?.providerStatus !== "CLAIMED_BY_RECIPIENT") {
    logger.error("[claim] versement NON lancé : la transaction a changé depuis la réclamation", {
      transactionId: String(transactionId),
      status: current?.status || null,
    });
    throw claimError("CLAIM_CLOSED");
  }
  const { submitExternalExecution } = require("../transactions/handlers/submitExternalExecution");
  return submitExternalExecution({
    req: { headers: {}, body: {}, user: null },
    transactionId: String(transactionId),
  });
}

/**
 * Réclamation : code SMS + réponse. Bonne paire ⇒ lien consommé, versement
 * lancé. Mauvaise ⇒ un essai de moins, réponse générique.
 *
 * ⚠️ LE VERROU. La transaction passe `pending → processing` par UNE mise à jour
 * conditionnelle (`status: pending` ET `AWAITING_RECIPIENT_CLAIM`) :
 *   - deux réclamations simultanées : une seule gagne ;
 *   - une annulation de l'expéditeur au même instant : la machine à états
 *     interdit `processing → cancelled`, et une annulation déjà passée fait
 *     échouer ce filtre — l'argent ne part jamais après une annulation.
 */
async function claim({ token, answer, code, now = Date.now() }) {
  const doc = await loadClaim(token, { withSecrets: true });
  if (!doc) throw claimError("CLAIM_NOT_FOUND");
  const tx = await loadTx(doc);

  const blocker = rules.claimBlocker({ claim: doc, txStatus: tx?.status, now });
  if (blocker) throw claimError(blocker);
  if (!doc.otpHash && !doc.linkCodeHash) throw claimError("OTP_REQUIRED");

  const attempt = await reserveAttempt(doc);

  if (!proofsMatch({ claim: doc, tx, answer, code, now })) {
    const attemptsLeft = await registerFailure(doc, tx, attempt);
    throw claimError(attemptsLeft ? "CLAIM_PROOF_INVALID" : "CLAIM_LOCKED", { attemptsLeft });
  }
  await giveBackAttempt(doc, attempt);

  /**
   * IDENTITÉ EXIGÉE (2026-12-15) : les preuves sont bonnes, mais l'argent ne
   * part qu'après la vérification d'identité. Un code demandé depuis la page
   * est consommé ; celui du SMS du lien reste valable avec le lien, sinon une
   * vérification reprise après 30 minutes obligerait à un second SMS. La page
   * enchaîne sur `/identity/start`.
   */
  if (doc.identityCheck?.required === true && doc.identityCheck?.status !== IDENTITY_STATUSES.APPROVED) {
    await ClaimModel().updateOne(
      { _id: doc._id, status: CLAIM_STATUSES.OPEN },
      { $set: { proofsVerifiedAt: new Date(now), otpHash: null, sandboxOtp: null } }
    );
    return {
      claimed: false,
      identityRequired: true,
      identityStatus: doc.identityCheck?.status || IDENTITY_STATUSES.REQUIRED,
    };
  }

  return lockAndRelease({ doc, tx, now });
}

/**
 * LE VERROU puis le versement — UN seul chemin, que la réclamation passe ou non
 * par la vérification d'identité.
 */
async function lockAndRelease({ doc, tx, now }) {
  const locked = await runtime.Transaction.updateOne(
    {
      _id: doc.transaction,
      status: "pending",
      providerStatus: "AWAITING_RECIPIENT_CLAIM",
      fundsReserved: true,
      reserveReleased: { $ne: true },
    },
    { $set: { status: "processing", providerStatus: "CLAIMED_BY_RECIPIENT", claimedByRecipientAt: new Date(now) } }
  );
  if (!locked.modifiedCount) throw claimError("CLAIM_ALREADY_USED");

  // Usage unique du lien, et le code ne resservira pas.
  await ClaimModel().updateOne(
    { _id: doc._id },
    { $set: { status: CLAIM_STATUSES.CLAIMED, claimedAt: new Date(now), otpHash: null, linkCodeHash: null, sandboxOtp: null } }
  );

  const execution = await release(doc.transaction);
  return {
    claimed: true,
    status: execution?.status || "processing",
    amount: decToNumber(tx.amountTarget),
    currency: tx.currencyTarget || tx.localCurrencySymbol || null,
  };
}

/**
 * Le destinataire refuse. Code SMS exigé (seul le titulaire du numéro peut
 * refuser) ; aucune réponse demandée. Gratuit pour l'expéditeur : l'argent lui
 * revient en entier (décision de l'utilisateur, 2026-11-04).
 */
async function refuse({ token, code, now = Date.now() }) {
  const doc = await loadClaim(token, { withSecrets: true });
  if (!doc) throw claimError("CLAIM_NOT_FOUND");
  const tx = await loadTx(doc);

  const blocker = rules.claimBlocker({ claim: doc, txStatus: tx?.status, now });
  if (blocker) throw claimError(blocker);
  if (!doc.otpHash && !doc.linkCodeHash) throw claimError("OTP_REQUIRED");

  const attempt = await reserveAttempt(doc);
  if (!codeMatches({ claim: doc, code, now })) {
    const attemptsLeft = await registerFailure(doc, tx, attempt);
    throw claimError(attemptsLeft ? "CLAIM_PROOF_INVALID" : "CLAIM_LOCKED", { attemptsLeft });
  }

  const won = await ClaimModel().updateOne(
    { _id: doc._id, status: CLAIM_STATUSES.OPEN },
    { $set: { status: CLAIM_STATUSES.REFUSED, refusedAt: new Date(now), otpHash: null, linkCodeHash: null, sandboxOtp: null } }
  );
  if (!won.modifiedCount) throw claimError("CLAIM_ALREADY_USED");

  const { cancelWithoutFee } = require("../transactions/handlers/cancelTransaction");
  await cancelWithoutFee({ transactionId: doc.transaction, reason: "Refusé par le destinataire" });
  return { refused: true };
}

/* ------------------------------------------------------- simulation seulement */

/** Le lien de SIMULATION d'un transfert de l'appelant, ou une erreur. */
async function loadSandboxClaim({ transactionId, senderId }) {
  if (!mongoose.isValidObjectId(String(transactionId)) || !mongoose.isValidObjectId(String(senderId))) {
    throw claimError("CLAIM_NOT_FOUND");
  }
  const doc = await ClaimModel()
    .findOne({
      transaction: new mongoose.Types.ObjectId(String(transactionId)),
      sender: new mongoose.Types.ObjectId(String(senderId)),
      mode: "sandbox",
    })
    .select("+otpHash +sandboxOtp")
    .lean();
  if (!doc) throw claimError("CLAIM_NOT_FOUND");
  const tx = await loadTx(doc);
  const blocker = rules.claimBlocker({ claim: doc, txStatus: tx?.status });
  if (blocker) throw claimError(blocker);
  return doc;
}

/** Remplace le jeton : l'ancien lien cesse aussitôt de fonctionner (son code est remplacé à l'envoi). */
async function rotateToken(doc) {
  const token = rules.newClaimToken();
  const updated = await ClaimModel().updateOne(
    { _id: doc._id, status: CLAIM_STATUSES.OPEN },
    { $set: { tokenHash: rules.hashClaimToken(token) } }
  );
  if (!updated.modifiedCount) throw claimError("CLAIM_CLOSED");
  return token;
}

/**
 * SIMULATION : nouveau lien pour un transfert de l'appelant. Aucun SMS ne part
 * en démonstration : l'expéditeur ouvre lui-même la page du destinataire, qui
 * affiche alors le code (lien de simulation seulement).
 */
async function rotateSandboxLink({ transactionId, senderId }) {
  const doc = await loadSandboxClaim({ transactionId, senderId });
  const token = await rotateToken(doc);
  return { link: sms.buildClaimLink(token) };
}

/**
 * SIMULATION, UN SEUL TÉLÉPHONE : répondre à la place du destinataire. Passe
 * par le MÊME `claim` que la page du destinataire — réponse vérifiée, essais
 * comptés, blocage au cinquième ; seul le code SMS, affiché en démonstration de
 * toute façon, est fourni par le serveur.
 */
async function sandboxAnswerAsRecipient({ transactionId, senderId, answer, now = Date.now() }) {
  const doc = await loadSandboxClaim({ transactionId, senderId });
  const token = await rotateToken(doc);

  let code = doc.sandboxOtp && !rules.otpExpired({ claim: doc, now }) ? doc.sandboxOtp : null;
  if (!code) code = (await requestCode(token, { now })).sandboxCode;

  return claim({ token, answer, code, now });
}

/** Notre panne ne coûte pas un renvoi au client ; l'écart d'une minute demeure. */
async function giveBackResend(doc, counter) {
  try {
    await ClaimModel().updateOne({ _id: doc._id, [counter]: { $gt: 0 } }, { $inc: { [counter]: -1 } });
  } catch (err) {
    logger.error("[claim] renvoi non rendu — CONSÉQUENCE : un renvoi est compté pour une panne qui est la nôtre", {
      claimId: String(doc._id),
      message: err?.message,
    });
  }
}

/**
 * RENVOI DU LIEN PAR L'EXPÉDITEUR (2026-12-16). Défaut corrigé : en réel, un
 * SMS du lien qui échouait à l'initiation ne pouvait JAMAIS être renvoyé (seule
 * la simulation le permettait) — fonds réservés, destinataire jamais prévenu,
 * expéditeur réduit à annuler et payer des frais pour une panne qui était la
 * nôtre. Propriétaire seul (autrui ⇒ « introuvable »), lien encore utilisable,
 * 3 renvois au plus, une minute d'écart. Le lien est RÉGÉNÉRÉ : l'ancien ne
 * vaut plus rien (un lien transmis par erreur est désactivé par le renvoi).
 * Le numéro reste celui fixé à l'initiation : l'expéditeur ne peut pas le changer ici.
 */
async function resendClaimLink({ transactionId, senderId, now = Date.now() }) {
  if (!mongoose.isValidObjectId(String(transactionId)) || !mongoose.isValidObjectId(String(senderId))) {
    throw claimError("CLAIM_NOT_FOUND");
  }
  const doc = await ClaimModel()
    .findOne({
      transaction: new mongoose.Types.ObjectId(String(transactionId)),
      sender: new mongoose.Types.ObjectId(String(senderId)),
    })
    .select("+recipientPhoneE164")
    .lean();
  if (!doc) throw claimError("CLAIM_NOT_FOUND");

  return resendLink({ doc, now, by: "sender" });
}

/**
 * RENVOI PAR L'ÉQUIPE (2026-12-30), à la demande du client. Mêmes gardes, même
 * numéro ; un compteur à part, pour ne pas prendre les essais de l'expéditeur.
 * Un lien bloqué, refusé ou expiré ne se rouvre pas.
 */
async function resendClaimLinkAsStaff({ transactionId, staffId, now = Date.now() }) {
  if (!mongoose.isValidObjectId(String(transactionId)) || !mongoose.isValidObjectId(String(staffId))) {
    throw claimError("CLAIM_NOT_FOUND");
  }
  const doc = await ClaimModel()
    .findOne({ transaction: new mongoose.Types.ObjectId(String(transactionId)), mode: { $ne: "sandbox" } })
    .select("+recipientPhoneE164")
    .lean();
  if (!doc) throw claimError("CLAIM_NOT_FOUND");

  return resendLink({ doc, now, by: "staff", set: { staffLastResentBy: new mongoose.Types.ObjectId(String(staffId)) } });
}

/** Nouveau lien au numéro de l'initiation ; l'ancien ne vaut plus rien. */
async function resendLink({ doc, now, by, set = {} }) {
  const counter = rules.RESEND_COUNTERS[by];
  const used = Number(doc[counter] || 0);

  const tx = await runtime.Transaction.findById(doc.transaction)
    .select("status mode amountTarget currencyTarget localCurrencySymbol senderName")
    .lean();
  const blocker = rules.claimBlocker({ claim: doc, txStatus: tx?.status, now }) || rules.linkResendBlocker({ claim: doc, now, by });
  if (blocker) throw claimError(blocker);

  /**
   * Réservation du renvoi AVANT l'envoi : deux appuis simultanés, de la même
   * personne ou de l'expéditeur et d'un agent, ne font qu'un renvoi.
   */
  const reserved = await ClaimModel().updateOne(
    {
      _id: doc._id,
      status: CLAIM_STATUSES.OPEN,
      linkLastResentAt: doc.linkLastResentAt || null,
      // Champ absent d'un lien antérieur : `null` le trouve, pas `0`.
      [counter]: doc[counter] ?? null,
    },
    { $set: { ...set, linkLastResentAt: new Date(now) }, $inc: { [counter]: 1 } }
  );
  if (!reserved.modifiedCount) throw claimError("LINK_RESEND_COOLDOWN");

  const token = await rotateToken(doc);
  const out = await sendLinkAfterCommit({
    tx: { ...tx, _id: doc.transaction },
    token,
    recipientPhoneE164: doc.recipientPhoneE164,
    senderName: tx?.senderName || "",
  });
  if (!out?.sent && doc.mode !== "sandbox") {
    if (rules.smsSurelyNotSent(out?.reason)) await giveBackResend(doc, counter);
    throw claimError("LINK_SMS_FAILED");
  }

  return {
    sent: out?.sent === true,
    phoneLast4: doc.recipientPhoneLast4 || null,
    resendsLeft: Math.max(0, rules.MAX_LINK_RESENDS - (used + 1)),
  };
}

/* ── Après une revue anti-blanchiment (2026-12-24) ─────────────────────── */

/** Le lien vit aussi longtemps que la transaction, dont l'échéance vient de repartir. */
async function extendClaimAfterReview({ transactionId, expiresAt, session = null }) {
  await ClaimModel().updateOne(
    { transaction: transactionId, status: CLAIM_STATUSES.OPEN },
    { $set: { expiresAt } },
    session ? { session } : undefined
  );
}

/**
 * Premier envoi du lien d'un transfert APPROUVÉ : il n'était pas parti à
 * l'initiation. Le jeton d'origine n'est écrit nulle part en clair : on en tire
 * un nouveau. Ne compte pas dans les renvois de l'expéditeur.
 */
async function sendLinkAfterReview({ transactionId }) {
  const doc = await ClaimModel()
    .findOne({ transaction: new mongoose.Types.ObjectId(String(transactionId)) })
    .select("+recipientPhoneE164")
    .lean();
  if (!doc) throw claimError("CLAIM_NOT_FOUND");

  const tx = await runtime.Transaction.findById(doc.transaction)
    .select("status mode amountTarget currencyTarget localCurrencySymbol senderName")
    .lean();
  const blocker = rules.claimBlocker({ claim: doc, txStatus: tx?.status });
  if (blocker) throw claimError(blocker);

  return sendLinkAfterCommit({
    tx: { ...tx, _id: doc.transaction },
    token: await rotateToken(doc),
    recipientPhoneE164: doc.recipientPhoneE164,
    senderName: tx?.senderName || "",
  });
}

/* ── Identité du destinataire (2026-12-15) ─────────────────────────────── */

function identityLevelName(env = process.env) {
  return String(env.SUMSUB_RECIPIENT_LEVEL_NAME || "").trim();
}

/** La vérification d'identité peut-elle fonctionner en réel ? PUR. */
function identityConfigured(env = process.env) {
  const { credentials } = require("../sumsub/sumsubClient");
  return Boolean(credentials(env) && identityLevelName(env));
}

function sumsubDeps() {
  return require("../sumsub/sumsubClient");
}

async function loadIdentityClaim(token, now) {
  const query = rules.isWellFormedToken(token)
    ? ClaimModel().findOne({ tokenHash: rules.hashClaimToken(token) }).select("+identityCheck.applicantId")
    : null;
  const doc = query ? await query.lean() : null;
  if (!doc) throw claimError("CLAIM_NOT_FOUND");
  const tx = await loadTx(doc);
  const blocker = rules.claimBlocker({ claim: doc, txStatus: tx?.status, now });
  if (blocker) throw claimError(blocker);
  if (doc.identityCheck?.required !== true) throw claimError("IDENTITY_NOT_REQUIRED");
  return { doc, tx };
}

/**
 * Ouvre la vérification : crée (une fois) le demandeur Sumsub, puis rend un
 * jeton COURT pour le SDK web de la page. Exige des preuves récentes.
 */
async function startIdentity({ token, now = Date.now(), env = process.env, deps = sumsubDeps() }) {
  const { doc, tx } = await loadIdentityClaim(token, now);

  const proofsAt = doc.proofsVerifiedAt ? new Date(doc.proofsVerifiedAt).getTime() : 0;
  if (!proofsAt || now - proofsAt > identityRules.IDENTITY_PROOF_WINDOW_MS) throw claimError("IDENTITY_PROOFS_REQUIRED");

  // Simulation : aucune pièce réelle, aucun appel ; l'identité est tenue pour
  // vérifiée (comptes de simulation seulement, jamais en réel).
  if (doc.mode === "sandbox") {
    await ClaimModel().updateOne(
      { _id: doc._id },
      { $set: { "identityCheck.status": IDENTITY_STATUSES.APPROVED, "identityCheck.decidedAt": new Date(now) } }
    );
    return { sandbox: true, accessToken: null };
  }

  if (!identityConfigured(env)) throw claimError("IDENTITY_UNAVAILABLE");
  const levelName = identityLevelName(env);
  const externalUserId = `claim-${String(doc._id)}`;

  let applicantId = doc.identityCheck?.applicantId || null;
  try {
    if (!applicantId) {
      const created = await deps.createApplicant({
        externalUserId,
        levelName,
        fixedInfo: identityRules.fixedInfoFor(tx?.nameDestinataire),
        env,
      });
      applicantId = String(created?.id || "");
      if (!applicantId) throw new Error("SUMSUB_APPLICANT_ID_MISSING");
      await ClaimModel().updateOne(
        { _id: doc._id },
        {
          $set: {
            "identityCheck.applicantId": applicantId,
            "identityCheck.status": IDENTITY_STATUSES.PENDING,
            "identityCheck.startedAt": new Date(now),
          },
        }
      );
    }
    const sdk = await deps.createSdkAccessToken({ userId: externalUserId, levelName, ttlInSecs: 600, env });
    if (!sdk?.token) throw new Error("SUMSUB_SDK_TOKEN_MISSING");
    return { sandbox: false, accessToken: String(sdk.token), expiresInSec: 600 };
  } catch (err) {
    logger.error("[claim-identity] ouverture impossible", {
      claimId: String(doc._id),
      errorCode: err?.code || null,
      providerStatus: err?.providerStatus || null,
    });
    throw claimError("IDENTITY_UNAVAILABLE");
  }
}

/**
 * Relit la décision chez Sumsub (elle fait foi) et agit : VALIDÉE + nom
 * concordant ⇒ verrou puis versement ; rejetée ⇒ lien bloqué, l'expéditeur
 * peut annuler (fonds rendus) ; doute ⇒ revue, rien ne part.
 */
async function completeIdentity({ token, now = Date.now(), env = process.env, deps = sumsubDeps() }) {
  const { doc, tx } = await loadIdentityClaim(token, now);
  if (!doc.proofsVerifiedAt) throw claimError("IDENTITY_PROOFS_REQUIRED");

  let decision = doc.identityCheck?.status;

  if (decision !== IDENTITY_STATUSES.APPROVED) {
    const applicantId = doc.identityCheck?.applicantId;
    if (!applicantId) return { claimed: false, identityStatus: doc.identityCheck?.status || IDENTITY_STATUSES.REQUIRED };

    let status;
    let applicant = null;
    try {
      status = await deps.getApplicantStatus({ applicantId, env });
      if (String(status?.reviewResult?.reviewAnswer || "").toUpperCase() === "GREEN") {
        applicant = await deps.getApplicantData({ applicantId, env });
      }
    } catch (err) {
      logger.warn("[claim-identity] relecture impossible", {
        claimId: String(doc._id),
        providerStatus: err?.providerStatus || null,
      });
      return { claimed: false, identityStatus: doc.identityCheck?.status || IDENTITY_STATUSES.PENDING };
    }

    const nameMatches = applicant ? identityRules.namesMatch(tx?.nameDestinataire, identityRules.documentNamesOf(applicant)) : null;
    decision = identityRules.identityDecision({ status, nameMatches });

    const set = { "identityCheck.status": decision };
    if (decision !== IDENTITY_STATUSES.PENDING) set["identityCheck.decidedAt"] = new Date(now);
    if (decision === IDENTITY_STATUSES.REJECTED) {
      set.status = CLAIM_STATUSES.LOCKED;
      set.lockedAt = new Date(now);
    }
    await ClaimModel().updateOne({ _id: doc._id, status: CLAIM_STATUSES.OPEN }, { $set: set });

    logger.info("[claim-identity] décision relue", { claimId: String(doc._id), decision, nameMatches });

    if (decision === IDENTITY_STATUSES.REJECTED) {
      // Le message promettait « l'expéditeur a été prévenu » sans que rien ne parte.
      await notifySender(tx, "claim_rejected");
      throw claimError("IDENTITY_REJECTED");
    }
    if (decision !== IDENTITY_STATUSES.APPROVED) return { claimed: false, identityStatus: decision };
  }

  return lockAndRelease({ doc, tx, now });
}

module.exports = {
  createClaim,
  resendClaimLink,
  resendClaimLinkAsStaff,
  startIdentity,
  completeIdentity,
  identityConfigured,
  sendLinkAfterCommit,
  claimLinkFor,
  extendClaimAfterReview,
  sendLinkAfterReview,
  inspect,
  requestCode,
  claim,
  refuse,
  rotateSandboxLink,
  sandboxAnswerAsRecipient,
  // pour les tests
  _proofsMatch: proofsMatch,
};
