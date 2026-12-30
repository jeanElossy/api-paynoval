// File: src/services/transactions/handlers/initiateExternalTransactions.js
"use strict";

const { requireAccountHolderName, resolvePayoutRecipientName } = require("../../payoutRecipients/payoutRecipientName");
const { assessFirstTransfer, isFirstTransferToRecipient, isFirstInteracTransferToRecipient } = require("../../payoutRecipients/newRecipientGuard");
const { identityRequirement } = require("../../transferClaims/recipientIdentityRules");
const { interacContactOf, interacRecipientOf, INTERAC_FLOWS } = require("../shared/interacContact");
const createError = require("http-errors");
const { USER_MODE_FIELDS, resolveUserMode } = require("../../../utils/accountMode");
const { getTxMetrics } = require("../../txMetrics");
const { resoudreTypeExterne, exigeQuestionDeSecurite, typeOperationPourSens } = require("../shared/externalTxType");

const runtime = require("../shared/runtime");
const { openStepUpReview } = require("../../risk/stepUpReview");
const { getLimitService } = require("../../limits/limitService");
const { operationsOfTransaction, railOfTransaction } = require("../../limits/limitUsage");
const { assertOperatorAmount } = require("../../limits/operatorAmountLimits");
const { validationService, logTransaction, logger, normCur, generateTransactionRef, reserveSenderFunds, normalizePricingSnapshot, normalizeTreasurySystemType, startTxSession, maybeSessionOpts, runInTransaction, safeAbort, safeEndSession } = runtime;

/**
 * Modèles liés PARESSEUSEMENT : chaque accès de propriété va chercher le
 * modèle au moment de l'usage. Les déstructurer directement résolvait la
 * connexion Mongo au chargement du fichier, ce qui rendait ce module
 * impossible à charger hors d'un serveur démarré.
 */
const { User, Transaction } = runtime.lazyModels(["User", "Transaction"]);

const { notifyTransactionEvent } = require("../transactionNotificationService");
const { realNameOf } = require("../operationNotificationCopy");

const {
  sanitize,
  isEmailLike,
  toFloat,
  round2,
  dec2,
  decRate,
  sha256Hex,
  hashSecurityAnswer,
  MAX_DESC_LENGTH,
} = require("../shared/helpers");
const { buildAutoCancelFields, getAutoCancelAfterDays } = require("../shared/autoCancelPolicy");

const {
  pickBodyPricingInput,
  resolvePricingPayload,
  reopenRefusedQuote,
  extractPricingBundle,
  buildInitiationMoney,
} = require("../shared/pricing");

const {
  clientAnnotations,
  OUTBOUND_EXTERNAL_FLOWS,
  INBOUND_EXTERNAL_FLOWS,
  resolveExternalFlow,
  isOutboundExternalFlow,
  isInboundExternalFlow,
  resolveProviderForFlow,
  resolveCountries,
  resolveCurrencies,
  buildExternalMetadata,
  buildExternalMeta,
  redactSensitiveFields,
  maskPan,
  maskLast4,
} = require("./flowHelpers");

const {
  COUNTRY_RULES,
  getCountryKey,
  normalizeCurrency,
  validateOutboundExternalCorridor,
  validateInboundExternalCorridor,
} = require("./corridorValidation");

const {
  assertUserCanTransact,
  buildEligibilitySnapshot,
  mergeEligibilityMetadata,
} = require("../shared/transactionEligibility");

const { submitExternalExecution } = require("./submitExternalExecution");
const claimService = require("../../transferClaims/claimService");
const { claimLinkBase } = require("../../transferClaims/claimSms");
const { assertDepositFromOwnPhone, assertWithdrawalToOwnPhone } = require("../withdrawOwnership");
const { assertPaymentCode } = require("../../security/paymentCode");
const { assertTransition } = require("../../transactionStateMachine");
const { assertRecipientAccountExists } = require("../../payoutRecipients/recipientAccountGate");
const { normalizeE164 } = require("../../transferClaims/claimRules");
const { toE164 } = require("../../../utils/phone");
const { resolvePersistedIdempotencyKey } = require("../../../utils/idempotencyKeys");

const DEFAULT_FEES_TREASURY_SYSTEM_TYPE = "FEES_TREASURY";
const DEFAULT_FEES_TREASURY_LABEL = "PayNoval Fees Treasury";

const { assertSecretQuestion, visibleFacts } = require("../../security/secretQuestion");

const USER_CORRIDOR_SELECT = [
  ...USER_MODE_FIELDS,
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

function ensureBearer(req) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw createError(401, "Token manquant");
  }

  return authHeader;
}

function resolveFeesTreasurySeed() {
  const treasurySystemType = normalizeTreasurySystemType
    ? normalizeTreasurySystemType(DEFAULT_FEES_TREASURY_SYSTEM_TYPE)
    : DEFAULT_FEES_TREASURY_SYSTEM_TYPE;

  return {
    treasuryUserId: null,
    treasurySystemType,
    treasuryLabel: DEFAULT_FEES_TREASURY_LABEL,
  };
}

function pickExternalDisplayName(body = {}) {
  return sanitize(
    body.recipientName ||
      body.accountHolder ||
      body.cardHolder ||
      body.toName ||
      body.recipientInfo?.name ||
      body.beneficiary?.name ||
      "Bénéficiaire externe"
  );
}

function pickExternalRecipientEmail(body = {}) {
  const email =
    body.toEmail ||
    body.recipientEmail ||
    body.recipientInfo?.email ||
    body.recipientInfo?.recipientEmail ||
    body.beneficiary?.email ||
    "";

  if (!isEmailLike(email)) return null;

  return String(email).trim().toLowerCase();
}

function normalizeMethodForPricing(body = {}, provider = "") {
  const method = String(body.method || "").trim().toUpperCase();

  if (method) return method;

  const methodType = String(body.methodType || "").trim().toLowerCase();

  if (methodType === "internal") return "INTERNAL";
  if (methodType === "visa" || methodType === "card") return "VISA";
  // Virement Interac (2026-12-16) : la méthode suit le prestataire, jamais deviné autrement.
  if (methodType === "interac" || String(provider || "").toLowerCase() === "interac") return "INTERAC";

  if (
    [
      "mobilemoney",
      "mobile_money",
      "momo",
      "mobilemoneyaccount",
      "mobile_money_account",
    ].includes(methodType)
  ) {
    return "MOBILE_MONEY";
  }

  if (provider) return String(provider).trim().toUpperCase();

  return "MOBILE_MONEY";
}

/**
 * La résolution du type vit désormais dans `shared/externalTxType.js`, module
 * PUR et testé. Elle rend `null` quand l'appelant ne déclare rien, au lieu de
 * choisir `TRANSFER` à sa place : dépôt, retrait et transfert n'ont pas les
 * mêmes barèmes, et deviner produisait un prix plausible sur la mauvaise règle.
 */

function buildRecipientExternalMeta(flow, body = {}) {
  if (flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_MOBILEMONEY_PAYOUT) {
    return {
      phoneNumber:
        body.phoneNumber ||
        body.toPhone ||
        body.recipientPhone ||
        body.recipient ||
        body.beneficiary?.phoneNumber ||
        null,
      operator:
        body.operator ||
        body.operatorName ||
        body.metadata?.provider ||
        body.meta?.provider ||
        null,
      recipientName:
        body.recipientName ||
        body.toName ||
        body.recipientInfo?.name ||
        body.beneficiary?.name ||
        null,
    };
  }


    if (flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_CARD_PAYOUT) {
    return {
      maskedCardNumber:
        maskPan(body.cardNumber || body.beneficiary?.cardNumber) ||
        maskLast4(body.cardLast4 || body.recipientInfo?.cardLast4),
      cardHolder:
        body.cardHolder ||
        body.toName ||
        body.recipientName ||
        body.beneficiary?.cardHolder ||
        body.beneficiary?.name ||
        null,
      providerHint: body.provider || body.providerSelected || null,
    };
  }

  if (flow === INBOUND_EXTERNAL_FLOWS.MOBILEMONEY_COLLECTION_TO_PAYNOVAL) {
    return {
      phoneNumber:
        body.phoneNumber ||
        body.fromPhone ||
        body.recipientPhone ||
        body.beneficiary?.phoneNumber ||
        null,
      operator:
        body.operator ||
        body.operatorName ||
        body.metadata?.provider ||
        body.meta?.provider ||
        null,
    };
  }


  if (flow === INBOUND_EXTERNAL_FLOWS.CARD_TOPUP_TO_PAYNOVAL) {
    return {
      maskedCardNumber:
        maskPan(body.cardNumber || body.beneficiary?.cardNumber) ||
        maskLast4(body.cardLast4 || body.recipientInfo?.cardLast4),
      cardHolder:
        body.cardHolder ||
        body.senderName ||
        body.beneficiary?.cardHolder ||
        null,
      providerHint: body.provider || body.providerSelected || null,
    };
  }

  return {};
}

async function buildPricingContext({
  req,
  body,
  amount,
  country,
  provider,
  currencySourceISO,
  currencyTargetISO,
}) {
  /* Exige un jeton `Bearer` et lève sinon. La valeur n'est plus transmise au
     devis — il se calcule dans le processus — mais le CONTRÔLE reste. */
  ensureBearer(req);
  const effectiveBody = { ...body, ...req.body };

  /**
   * Règle B.2 — le chemin de l'argent échoue en FERMETURE. Un appelant qui ne
   * déclare ni `txType` ni `action` était tarifé comme un TRANSFER : un prix
   * d'apparence normale, calculé sur un barème qui n'est pas le sien.
   */
  const typeExterne = resoudreTypeExterne(effectiveBody);

  if (!typeExterne) {
    throw createError(
      400,
      "Type d'opération non déclaré : indiquez `txType` — TRANSFER, DEPOSIT ou WITHDRAW. Le tarif dépend du type, il ne peut pas être supposé.",
      { code: "TX_TYPE_REQUIRED" }
    );
  }

  const pricingInput = pickBodyPricingInput({
    ...effectiveBody,
    amount,
    fromCurrency: currencySourceISO,
    toCurrency: currencyTargetISO,
    provider,
    method: normalizeMethodForPricing(effectiveBody, provider),
    // The DECLARED type (`resoudreTypeExterne` above). `normalizeTxTypeForPricing`
    // was removed with the "no guessed type" change but this call stayed:
    // every external initiation threw a ReferenceError (2026-10-08).
    txType: typeExterne,
    fromCountry:
      effectiveBody.fromCountry || effectiveBody.sourceCountry || country,
    toCountry:
      effectiveBody.toCountry ||
      effectiveBody.targetCountry ||
      effectiveBody.destinationCountry ||
      country,
  });

  let pricingPayload;

  try {
    const {
      resolvePersistedIdempotencyKey,
    } = require("../../../utils/idempotencyKeys");

    /**
     * Même règle que sur le chemin interne : le prix appliqué est celui du
     * devis accepté. `effectiveBody` porte les alias historiques du verrou
     * (`pricingLockId`, `pricingId`, `quoteId`), que le mobile envoie tous.
     */
    pricingPayload = await resolvePricingPayload({
      pricingInput,
      quoteId:
        effectiveBody.effectivePricingId ||
        effectiveBody.pricingLockId ||
        effectiveBody.pricingId ||
        effectiveBody.quoteId ||
        null,
      userId: String(req.user?.id || req.user?._id || "").trim(),
      idempotencyKey: resolvePersistedIdempotencyKey(req, effectiveBody),
      contexte: "external",
    });
  } catch (e) {
    /* Nom corrigé le 2026-09-16 : ce chemin n'appelle plus aucun service tiers. */
    logger.error("[pricing/quote] erreur de tarification (externe)", {
      pricingInput,
      code: e?.code || null,
      status: e.status || e.response?.status,
      responseData: e.response?.data,
      message: e.message,
    });

    /**
     * ⚠️ UN REFUS DE DEVIS N'EST PAS UNE PANNE DE SERVICE — voir le même
     * raisonnement sur le chemin interne. « Ce devis a expiré » demande un
     * nouveau devis ; un 502 ferait réessayer à l'identique, sans fin.
     */
    if (e?.status >= 400 && e?.status < 500) throw e;

    throw createError(502, "Service pricing indisponible");
  }

  const {
    pricingSnapshot,
    grossFrom,
    fee,
    netFrom,
    netTo,
    treasuryRevenue,
  } = extractPricingBundle(pricingPayload, pricingInput);

  if (!Number.isFinite(grossFrom) || grossFrom <= 0) {
    throw createError(500, "grossFrom pricing invalide");
  }

  if (!Number.isFinite(fee) || fee < 0) {
    throw createError(500, "fee pricing invalide");
  }

  if (!Number.isFinite(netFrom) || netFrom < 0) {
    throw createError(500, "netFrom pricing invalide");
  }

  if (!Number.isFinite(netTo) || netTo <= 0) {
    throw createError(500, "netTo pricing invalide");
  }

  const amountSourceStd = round2(grossFrom);
  const feeSourceStd = round2(fee);
  const amountTargetStd = round2(netTo);
  /**
   * Pas de `|| 1` ici. Il y en avait un jusqu'au 2026-09-03, et il rendait la
   * garde de la ligne suivante INCAPABLE d'attraper ce qu'elle prétend
   * attraper : un `appliedRate` absent, nul ou `NaN` devenait 1 — un taux
   * 1:1 parfaitement fini et positif, qui franchit le contrôle. Sur une paire
   * XOF→EUR, cela transforme une panne de tarification en perte silencieuse
   * de trois ordres de grandeur (règle B.2 : le chemin de l'argent échoue en
   * FERMETURE, il ne prend pas de valeur par défaut).
   */
  const rateUsed = Number(pricingSnapshot?.result?.appliedRate);

  if (!Number.isFinite(rateUsed) || rateUsed <= 0) {
    throw createError(500, "Taux appliqué invalide");
  }

  return {
    pricingInput,
    pricingSnapshot,
    amountSourceStd,
    feeSourceStd,
    netFrom,
    amountTargetStd,
    rateUsed,
    treasuryRevenue,
  };
}

function safeResolveFlow(body) {
  try {
    return resolveExternalFlow(body || {});
  } catch {
    return null;
  }
}

function buildOutboundEligibilitySnapshot({ req, senderUser, senderEligibility }) {
  return {
    requester:
      req.transactionEligibility?.user ||
      senderEligibility.snapshot ||
      buildEligibilitySnapshot(senderUser),
    sender: senderEligibility.snapshot || buildEligibilitySnapshot(senderUser),
  };
}

function buildInboundEligibilitySnapshot({ req, receiverUser, receiverEligibility }) {
  return {
    requester:
      req.transactionEligibility?.user ||
      receiverEligibility.snapshot ||
      buildEligibilitySnapshot(receiverUser),
    receiver:
      receiverEligibility.snapshot || buildEligibilitySnapshot(receiverUser),
  };
}

/**
 * Interac RÉEL fermé tant que la spécification n'est pas branchée
 * (`providers/interac/interacAdapter.describeInterac`) : refus AVANT toute
 * réserve — sinon un retrait réserverait des fonds que l'exécution refuserait.
 * La simulation (comptes de démonstration) reste ouverte.
 */
function assertInteracOpenFor(flow, user) {
  if (!INTERAC_FLOWS.includes(flow) || resolveUserMode(user) !== "live") return;
  if (!require("../../../providers/interac/interacAdapter").describeInterac().ready) {
    throw createError(503, "Interac est momentanément indisponible. Réessayez plus tard.", { code: "INTERAC_UNAVAILABLE" });
  }
}

async function initiateOutboundExternal(req, res, next) {
  const session = await startTxSession();

  try {

    const body = req.body || {};
    const flow = resolveExternalFlow(body);

    if (!isOutboundExternalFlow(flow)) {
      throw createError(400, "Flow payout externe invalide");
    }

    const {
      amount,
      description = "",
      securityQuestion,
      securityAnswer,
      question,
      securityCode,
      country,
      metadata = {},
      meta = {},
    } = body;

    if (description && description.length > MAX_DESC_LENGTH) {
      throw createError(400, "Description trop longue");
    }

    const q = sanitize(securityQuestion || question || "");
    const aRaw = sanitize(securityAnswer || securityCode || "");

    /**
     * Exigée pour un transfert vers un tiers, pas pour un retrait vers soi
     * (`exigeQuestionDeSecurite`). Un retrait qui en porte une la garde ; un
     * retrait sans question n'a ni question ni empreinte — jamais l'empreinte
     * d'une chaîne vide, qu'une réponse vide suffirait à reproduire.
     */
    // Withdrawal to self or transfer to a third party — anything else is refused.
    const operationType = typeOperationPourSens(resoudreTypeExterne(body), "outbound");
    const questionExigee = exigeQuestionDeSecurite(operationType);
    const avecQuestion = Boolean(q && aRaw);

    if (questionExigee && !avecQuestion) {
      throw createError(400, "securityQuestion + securityAnswer requis");
    }

    if (!questionExigee && (q || aRaw) && !avecQuestion) {
      throw createError(400, "securityQuestion et securityAnswer vont ensemble");
    }

    const senderId = String(req.user?.id || req.user?._id || "").trim();

    if (!senderId) {
      throw createError(401, "Utilisateur non authentifié");
    }

    const amt = toFloat(amount ?? body.amountSource);

    if (!Number.isFinite(amt) || amt <= 0) {
      throw createError(400, "Montant invalide");
    }

    await validationService.validateTransactionAmount({ amount: amt });

    /**
     * ════════════════════════════════════════════════════════════════════
     * PHASE 1 — PRÉPARATION. AUCUNE TRANSACTION OUVERTE.
     * ════════════════════════════════════════════════════════════════════
     *
     * `buildPricingContext()` appelle la passerelle en HTTP POST avec un
     * délai d'attente de DOUZE SECONDES. Le laisser dans la transaction,
     * c'est tenir des verrous Mongo pendant qu'on attend un autre service —
     * et au-delà de `transactionLifetimeLimitSeconds` (60 s par défaut) le
     * serveur tue la transaction sous nos pieds.
     *
     * Tout ce bloc ne fait que lire, valider et calculer : rien à annuler.
     */

    const senderUser = await User.findById(senderId)
      .select(USER_CORRIDOR_SELECT)
      .lean()
      .session(null);
    if (!senderUser) {
      throw createError(403, "Utilisateur invalide");
    }

    const senderEligibility = assertUserCanTransact(senderUser, {
      roleLabel: "expéditeur",
      codePrefix: "SENDER",
    });

    const eligibilitySnapshot = buildOutboundEligibilitySnapshot({
      req,
      senderUser,
      senderEligibility,
    });

    const provider = resolveProviderForFlow(flow, body);
    const externalRecipientMeta = buildRecipientExternalMeta(flow, body);

    // Interac (2026-12-16) : retrait vers les coordonnées VÉRIFIÉES du profil, jamais celles du corps.
    assertInteracOpenFor(flow, senderUser);
    // Transfert à un TIERS : son nom et son e-mail / numéro canadien (liste fermée) ;
    // retrait vers SOI : les coordonnées vérifiées du profil.
    const isInteracTransfer = flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_INTERAC_PAYOUT && operationType === "TRANSFER";
    const interacContact = INTERAC_FLOWS.includes(flow)
      ? isInteracTransfer
        ? interacRecipientOf(body)
        : interacContactOf(senderUser)
      : null;

    /**
     * Nom du destinataire d'un versement mobile money (2026-12-15) — exigé par
     * le prestataire, contrôlé AVANT toute réservation de fonds. Retrait : le
     * nom du titulaire du compte ; transfert : le nom saisi par l'expéditeur.
     * Jamais le texte de remplissage « Bénéficiaire externe » (règle B.2).
     */
    const payoutRecipientName =
      flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_MOBILEMONEY_PAYOUT
        ? resolvePayoutRecipientName({ operationType, body, senderUser })
        : null;
    if (payoutRecipientName) externalRecipientMeta.recipientName = payoutRecipientName;

    if (questionExigee) {
      const beneficiary = { name: externalRecipientMeta.recipientName, phone: externalRecipientMeta.phoneNumber };
      assertSecretQuestion({ question: q, answer: aRaw, known: visibleFacts(senderUser, beneficiary, interacContact) });
    }

    const {
      country: resolvedCountry,
      fromCountry,
      toCountry,
    } = resolveCountries(body, country);

    /**
     * RETRAIT ⇒ VERS LE NUMÉRO DU COMPTE SEULEMENT (2026-11-04), avant tout
     * prix et toute réservation. Un retrait n'a ni question ni lien SMS : sans
     * ce contrôle, une session volée vidait le solde vers n'importe quel
     * numéro (`../withdrawOwnership.js`).
     */
    assertWithdrawalToOwnPhone({
      operationType: operationType,
      isMobileMoneyPayout: flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_MOBILEMONEY_PAYOUT,
      recipientPhone: externalRecipientMeta.phoneNumber,
      payoutCountry: toCountry || resolvedCountry,
      user: senderUser,
    });

    let { currencySourceISO, currencyTargetISO } = resolveCurrencies({
      body,
      normCur,
      country: resolvedCountry,
    });

    currencySourceISO = normalizeCurrency(currencySourceISO);
    currencyTargetISO = normalizeCurrency(currencyTargetISO);

    const requestedSourceCountry = body.fromCountry || body.sourceCountry || "";
    const requestedTargetCountry =
      body.toCountry ||
      body.destinationCountry ||
      body.targetCountry ||
      body.country ||
      toCountry ||
      resolvedCountry ||
      "";

    const corridorLock = validateOutboundExternalCorridor({
      flow,
      body,
      senderUser,
      fromCountry: requestedSourceCountry || fromCountry || "",
      toCountry: requestedTargetCountry,
      currencySource: currencySourceISO,
      currencyTarget: currencyTargetISO,
    });

    currencySourceISO = corridorLock.lockedSourceCurrency;
    currencyTargetISO = corridorLock.lockedTargetCurrency;

    /**
     * ══════════════════════════════════════════════════════════════════════
     * RÉCLAMATION PAR LE DESTINATAIRE (2026-11-04, décision de l'utilisateur)
     * ══════════════════════════════════════════════════════════════════════
     *
     * Un transfert vers un tiers partait chez le prestataire DÈS L'ENVOI : la
     * question de sécurité était exigée, hachée… et jamais vérifiée. Elle l'est
     * désormais, comme PayPal pour un paiement à un non-client : l'argent reste
     * réservé, le destinataire reçoit un lien par SMS et doit fournir le code
     * reçu ET la réponse. Le retrait vers soi (sans question) n'est pas concerné.
     *
     * Vérifié AVANT toute réserve : sans numéro joignable ni lien
     * constructible, on refuse (fermeture) et on ne réserve rien.
     */
    let claimPhoneE164 = null;
    // Interac à un tiers (2026-12-16) : c'est INTERAC qui prévient et authentifie le
    // bénéficiaire (question de sécurité ou dépôt automatique) — aucun lien PayNoval.
    if (questionExigee && !isInteracTransfer) {
      const isCardPayout = flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_CARD_PAYOUT;
      const rawPhone = isCardPayout
        ? body.phoneNumber
        : externalRecipientMeta.phoneNumber;
      // Indicatif du pays de DESTINATION, lu dans `COUNTRY_RULES` (code ISO de
      // chaque pays, zone XOF ouverte le 2026-12-15) : aucun indicatif supposé.
      const iso = COUNTRY_RULES[getCountryKey(corridorLock.lockedTargetCountry)]?.iso || "";

      // Mobile money : la table des pays (bornes de longueur, 10 chiffres en
      // Côte d'Ivoire) fait foi, au format local comme international. Le
      // contrôle générique (8 à 15 chiffres) ne vaut que pour la carte, dont
      // le destinataire peut être de n'importe quel pays (2026-12-13).
      claimPhoneE164 = isCardPayout
        ? normalizeE164(rawPhone) || toE164(rawPhone, iso).e164 || null
        : toE164(rawPhone, iso).e164 || null;

      if (!claimPhoneE164) {
        throw createError(
          400,
          isCardPayout
            ? "Numéro de téléphone du destinataire requis : il reçoit le lien pour accepter le transfert."
            : "Numéro du destinataire invalide.",
          { code: "RECIPIENT_PHONE_REQUIRED" }
        );
      }

      if (!claimLinkBase()) {
        throw createError(503, "Transfert momentanément indisponible : lien de réception non configuré.", {
          code: "CLAIM_LINK_UNCONFIGURED",
        });
      }

      // « Aucun compte pour ce numéro » (réponse formelle de l'opérateur) :
      // 422 RECIPIENT_ACCOUNT_NOT_FOUND, rien n'est réservé. Nom non
      // vérifiable, panne ou erreur : l'envoi continue par le lien (2026-12-13).
      await assertRecipientAccountExists({
        operationType: operationType,
        isMobileMoneyPayout: flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_MOBILEMONEY_PAYOUT,
        senderUser,
        provider,
        phoneE164: claimPhoneE164,
        // Ticket de la vérification montrée à l'expéditeur (2026-12-13) : s'il
        // vaut pour ce compte, cet opérateur et ce numéro, aucun second appel.
        ticket: body.recipientVerificationTicket,
      });
    }
    let claimToken = null;

    if (!currencySourceISO) {
      throw createError(400, "Devise source introuvable");
    }

    if (!currencyTargetISO) {
      throw createError(400, "Devise destination introuvable");
    }

    await validationService.detectBasicFraud({
      initiator: senderId,
      flow,
      amount: amt,
      currency: currencySourceISO,
    });

    req.body.senderCurrencyCode = currencySourceISO;
    req.body.localCurrencyCode = currencyTargetISO;
    req.body.senderCurrencySymbol = currencySourceISO;
    req.body.localCurrencySymbol = currencyTargetISO;

    req.body.currencySource = currencySourceISO;
    req.body.currencyTarget = currencyTargetISO;
    req.body.fromCurrency = currencySourceISO;
    req.body.toCurrency = currencyTargetISO;

    req.body.fromCountry = corridorLock.lockedSourceCountry;
    req.body.toCountry = corridorLock.lockedTargetCountry;
    req.body.sourceCountry = corridorLock.lockedSourceCountry;
    req.body.targetCountry = corridorLock.lockedTargetCountry;
    req.body.destinationCountry = corridorLock.lockedTargetCountry;
    req.body.country = corridorLock.lockedTargetCountry;

    req.body.description = sanitize(description);
    req.body.securityQuestion = q;
    req.body.securityAnswer = aRaw;

    // Fee discounts exist on PayNoval transfers only for now. A code is refused
    // out loud: dropping it would charge full price to a client expecting less.
    if (body.promoCode) {
      throw createError(400, "Ce code ne s'applique pas à ce type d'opération.");
    }

    const pricingCtx = await buildPricingContext({
      req,
      body,
      amount: amt,
      country: req.body.country,
      provider,
      currencySourceISO,
      currencyTargetISO,
    });

    // Montant que l'opérateur VERSERA : refusé ici, rien n'est réservé ni débité.
    if (flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_MOBILEMONEY_PAYOUT) {
      await assertOperatorAmount({
        operation: operationType,
        provider,
        operator: externalRecipientMeta.operator || provider,
        mode: resolveUserMode(senderUser),
        country: corridorLock.lockedTargetCountry,
        currency: currencyTargetISO,
        amount: pricingCtx.amountTargetStd,
      });
    }

    /**
     * GARDE-FOU « NOUVEAU NUMÉRO » (décision du 2026-12-15) — premier envoi vers
     * un numéro jamais payé avec succès par ce compte : plafonné (100 000 F CFA
     * / 200 $ CA) et confirmé par l'expéditeur (`newRecipientAcknowledged`).
     * Après le prix (montant débité connu), AVANT la réservation : un refus ne
     * bloque rien. Transferts vers un tiers seulement (le lien de réclamation
     * porte le numéro) ; le retrait vers soi n'est pas concerné.
     */
    let recipientIdentity = null;
    /**
     * Bénéficiaire déjà payé (`security/paymentCode.js`). Un retrait mobile money ne va
     * qu'au numéro du compte (`assertWithdrawalToOwnPhone`) ; une carte reste inconnue :
     * le code est alors toujours demandé.
     */
    let knownPayee = operationType === "WITHDRAW" && flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_MOBILEMONEY_PAYOUT;

    // Garde-fou du premier envoi, version Interac (même plafond, même confirmation).
    if (isInteracTransfer) {
      const isFirstTransfer = await isFirstInteracTransferToRecipient({
        senderId: senderUser._id,
        mode: resolveUserMode(senderUser),
        contact: interacContact,
      });
      knownPayee = !isFirstTransfer;
      assessFirstTransfer({
        isFirstTransfer,
        amount: pricingCtx.amountSourceStd,
        currency: currencySourceISO,
        acknowledged: body.newRecipientAcknowledged === true,
      });
    }

    if (claimPhoneE164 && flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_MOBILEMONEY_PAYOUT) {
      const isFirstTransfer = await isFirstTransferToRecipient({
        senderId: senderUser._id,
        mode: resolveUserMode(senderUser),
        phoneE164: claimPhoneE164,
      });
      knownPayee = !isFirstTransfer;
      assessFirstTransfer({
        isFirstTransfer,
        amount: pricingCtx.amountSourceStd,
        currency: currencySourceISO,
        acknowledged: body.newRecipientAcknowledged === true,
      });

      /**
       * IDENTITÉ DU DESTINATAIRE (décision du 2026-12-15) : pièce + selfie à la
       * réclamation au premier envoi vers ce numéro ou dès 200 000 F CFA /
       * 400 $ CA. Figée à la création du lien. Exigée mais IMPOSSIBLE (Sumsub
       * non configuré) ⇒ refus AVANT la réserve : des fonds bloqués sur un lien
       * que personne ne pourrait réclamer seraient pires qu'un refus net.
       */
      recipientIdentity = identityRequirement({
        amount: pricingCtx.amountSourceStd,
        currency: currencySourceISO,
        firstTransfer: isFirstTransfer,
      });
      if (recipientIdentity.required && resolveUserMode(senderUser) === "live" && !claimService.identityConfigured()) {
        throw createError(503, "Envoi momentanément indisponible vers ce bénéficiaire. Réessayez plus tard.", {
          code: "RECIPIENT_IDENTITY_UNAVAILABLE",
        });
      }
    }

    // Toujours du serveur : la référence rattache webhooks et support.
    const reference = await generateTransactionRef();
    const securityAnswerHash = avecQuestion ? hashSecurityAnswer(aRaw) : null;
    const amlSnapshot = req.aml || null;
    const treasurySeed = resolveFeesTreasurySeed();
    const autoCancelFields = buildAutoCancelFields();

        const txMetaBase = {
      ...clientAnnotations(meta),
      ...buildExternalMeta({
        senderUser,
        body: req.body,
        extra: {
          entry: "external_payout.pending",
          requestOrigin: "tx-core",
          externalRecipient: externalRecipientMeta,
          description: sanitize(description),
          securityQuestion: q,
          corridorLock: corridorLock.snapshot,
          effectivePricingId:
            body.effectivePricingId ||
            body.pricingLockId ||
            body.pricingId ||
            body.quoteId ||
            null,
          autoCancelAt: autoCancelFields.autoCancelAt,
          autoCancelAfterDays: getAutoCancelAfterDays(),
        },
      }),
    };

    const txMeta = mergeEligibilityMetadata(txMetaBase, eligibilitySnapshot);

    const txMetadataBase = {
      ...clientAnnotations(metadata),
      ...buildExternalMetadata({
        flow,
        provider,
        body: req.body,
        extra: {
          externalRecipient: externalRecipientMeta,
          ...(interacContact ? { interacContact } : {}),
          corridorLock: corridorLock.snapshot,
          autoCancelAt: autoCancelFields.autoCancelAt,
          autoCancelAfterDays: getAutoCancelAfterDays(),
        },
      }),
      corridorLock: corridorLock.snapshot,
      autoCancelAt: autoCancelFields.autoCancelAt,
      autoCancelAfterDays: getAutoCancelAfterDays(),
    };

    const txMetadata = mergeEligibilityMetadata(
      txMetadataBase,
      eligibilitySnapshot
    );

    const destinationValue =
      flow === OUTBOUND_EXTERNAL_FLOWS.PAYNOVAL_TO_MOBILEMONEY_PAYOUT
        ? "mobilemoney"
        : "visa_direct";

    /**
     * ════════════════════════════════════════════════════════════════════
     * PHASE 2 — UNITÉ DE TRAVAIL. REJOUABLE DE BOUT EN BOUT.
     * ════════════════════════════════════════════════════════════════════
     *
     * Ne reste ici que ce qui doit être atomique : la création de la
     * transaction et la réservation des fonds. Rien n'en sort — ni réseau,
     * ni réponse HTTP, ni journal d'audit — donc le pilote peut réexécuter
     * ce corps autant de fois que Mongo le demande.
     */
    const tx = await runInTransaction(session, async (sess) => {
      const sessOpts = maybeSessionOpts(sess);
      const txSession = sessOpts.session || null;
      const assertWithinLimits = (transactionId = null) =>
        getLimitService().assertWithinLimits({
          userId: senderUser._id,
          operation: operationsOfTransaction({ flow, operationType })[0],
          rail: railOfTransaction({ flow }),
          currency: currencySourceISO,
          amount: pricingCtx.amountSourceStd,
          transactionId,
          session: txSession,
        });
      const assertCode = (transactionId = null) =>
        assertPaymentCode({
          userId: senderUser._id,
          deviceId: req.device?._id,
          knownPayee,
          amount: pricingCtx.amountSourceStd,
          currency: currencySourceISO,
          transactionId,
          idempotencyKey: resolvePersistedIdempotencyKey(req, body),
          digest: req.sca?.paymentDigest || null,
          session: txSession,
        });
      if (!txSession) {
        await assertWithinLimits();
        await assertCode();
      }

      const [tx] = await Transaction.create(
        [
          {
            // Mode de l'expéditeur relu en base : il choisit, plus loin,
            // l'adaptateur prestataire (réel ou de simulation).
            mode: resolveUserMode(senderUser),
            userId: senderUser._id,
            internalImported: false,

            flow,
            operationKind: "transfer",
            // Retrait vers soi ou transfert à un tiers : déclaré, contrôlé plus haut.
            operationType,
            initiatedBy: "user",
            context: "external_payout",
            contextId: null,

            reference,
            idempotencyKey: resolvePersistedIdempotencyKey(req, body) || null,

            sender: senderUser._id,
            receiver: null,

            senderName: senderUser.fullName,
            senderEmail: senderUser.email,
            nameDestinataire: payoutRecipientName || (isInteracTransfer ? interacContact.name : null) || pickExternalDisplayName(body),
            recipientEmail: pickExternalRecipientEmail(body),

            destination: destinationValue,
            funds: "paynoval",
            provider,
            operator:
              body.operator || body.operatorName || txMetadata?.provider || null,
            country: sanitize(corridorLock.lockedTargetCountry),

            amount: dec2(pricingCtx.amountSourceStd),
            transactionFees: dec2(pricingCtx.feeSourceStd),
            netAmount: dec2(pricingCtx.netFrom),
            exchangeRate: decRate(pricingCtx.rateUsed),
            localAmount: dec2(pricingCtx.amountTargetStd),

            senderCurrencySymbol: currencySourceISO,
            localCurrencySymbol: currencyTargetISO,

            amountSource: dec2(pricingCtx.amountSourceStd),
            amountTarget: dec2(pricingCtx.amountTargetStd),
            feeSource: dec2(pricingCtx.feeSourceStd),
            fxRateSourceToTarget: decRate(pricingCtx.rateUsed),
            currencySource: currencySourceISO,
            currencyTarget: currencyTargetISO,

            money: {
              source: {
                amount: pricingCtx.amountSourceStd,
                currency: currencySourceISO,
              },
              feeSource: {
                amount: pricingCtx.feeSourceStd,
                currency: currencySourceISO,
              },
              target: {
                amount: pricingCtx.amountTargetStd,
                currency: currencyTargetISO,
              },
              fxRateSourceToTarget: pricingCtx.rateUsed,
            },

            pricingSnapshot: normalizePricingSnapshot(pricingCtx.pricingSnapshot),
            pricingRuleApplied: pricingCtx.pricingSnapshot?.ruleApplied || null,
            pricingFxRuleApplied:
              pricingCtx.pricingSnapshot?.fxRuleApplied || null,

            feeSnapshot: {
              fee: pricingCtx.feeSourceStd,
              netAfterFees: pricingCtx.netFrom,
              convertedNetAfterFees: pricingCtx.amountTargetStd,
              exchangeRate: pricingCtx.rateUsed,
              pricingDebug: pricingCtx.pricingSnapshot?.debug || null,
            },
            feeActual: null,
            feeId: null,

            treasuryRevenue: pricingCtx.treasuryRevenue,
            treasuryRevenueCredited: false,
            treasuryRevenueCreditedAt: null,
            treasuryUserId: treasurySeed.treasuryUserId,
            treasurySystemType: treasurySeed.treasurySystemType,
            treasuryLabel: treasurySeed.treasuryLabel,

            securityQuestion: q,
            securityAnswerHash,
            securityCode: securityAnswerHash,

            amlSnapshot,
            amlStatus: amlSnapshot?.status || "passed",

            description: sanitize(description),
            orderId: sanitize(String(body.orderId || "")).slice(0, 64) || null,

            metadata: txMetadata,
            meta: txMeta,

            /**
             * ⚠️ ÉTAT INITIAL DÉCIDÉ PAR LE SCORE DE RISQUE.
             *
             * `amlMiddleware` s'exécute AVANT que la transaction existe : il ne
             * peut pas poser d'état, il pose son verdict sur `req.riskVerdict`.
             * C'est ici qu'il s'applique.
             *
             * `pending_review` n'est PAS un refus. Les fonds sont réservés
             * exactement comme pour un `pending` — indispensable : laisser le
             * solde disponible pendant la revue permettrait de le dépenser
             * ailleurs, et la transaction deviendrait impayable au moment de sa
             * validation. Seule la CONFIRMATION attend un opérateur.
             *
             * Sur un rail EXTERNE, la conséquence est plus forte encore :
             * aucune exécution prestataire ne part tant que l'état n'est pas
             * confirmé. La revue arrête donc l'argent AVANT qu'il ne quitte la
             * plateforme, ce qu'un contrôle après coup ne peut plus faire.
             */
            status:
              req?.riskVerdict?.band === "review" ? "pending_review" : "pending",
            riskScore:
              typeof req?.riskVerdict?.score === "number"
                ? req.riskVerdict.score
                : null,
            riskReasons: Array.isArray(req?.riskVerdict?.reasons)
              ? req.riskVerdict.reasons
              : null,
            // Posée par le prestataire, jamais par le client.
            providerReference: null,
            providerStatus: "PENDING_USER_CONFIRMATION",

            ...autoCancelFields,

            fundsReserved: false,
            fundsReservedAt: null,
            fundsCaptured: false,
            fundsCapturedAt: null,
            beneficiaryCredited: false,
            beneficiaryCreditedAt: null,
            reserveReleased: false,
            reserveReleasedAt: null,
            reversedAt: null,
            executedAt: null,
            attemptCount: 0,
            lastAttemptAt: null,
            lockedUntil: null,
          },
        ],
        sessOpts
      );

      await reserveSenderFunds({
        transaction: tx,
        senderId: senderUser._id,
        amount: pricingCtx.amountSourceStd,
        currency: currencySourceISO,
        session: sess,
      });

      // Plafonds revérifiés ICI, où deux envois simultanés se suivent (2026-12-23).
      if (txSession) {
        await assertWithinLimits(tx._id);
        await assertCode(tx._id);
      }

      tx.fundsReserved = true;
      tx.fundsReservedAt = new Date();
      tx.providerStatus = "FUNDS_RESERVED";

      /**
       * Le lien naît DANS la transaction de la réserve : pas de réserve sans
       * lien, pas de lien sans réserve. Un rejeu du corps recrée l'un et
       * l'autre (l'essai précédent a été annulé avec la transaction Mongo).
       */
      if (claimPhoneE164) {
        claimToken = await claimService.createClaim({
          tx,
          recipientPhoneE164: claimPhoneE164,
          session: sessOpts.session || null,
          identity: recipientIdentity,
        });
        tx.providerStatus = "AWAITING_RECIPIENT_CLAIM";
      }

      await tx.save(sessOpts);

      /**
       * Écrit dans l'Outbox SOUS LA MÊME SESSION : si la réservation est
       * annulée, l'événement disparaît avec elle.
       */
      await notifyTransactionEvent(tx, "initiated", sess, currencySourceISO);

      return tx;
    });

    /**
     * Journal d'audit : APRÈS le commit, jamais dedans. Un rejeu du corps le
     * dupliquerait, et une trace d'audit en double vaut une trace fausse.
     */
    logTransaction({
      userId: senderId,
      type: "initiate",
      provider,
      amount: pricingCtx.amountSourceStd,
      currency: currencySourceISO,
      toEmail:
        tx.recipientEmail ||
        externalRecipientMeta.phoneNumber ||
        externalRecipientMeta.iban ||
        externalRecipientMeta.maskedCardNumber ||
        "",
      details: {
        transactionId: tx._id.toString(),
        reference: tx.reference,
        flow,
        corridorLock: corridorLock.snapshot,
        autoCancelAt: tx.autoCancelAt || null,
        eligibility: {
          sender: {
            emailVerified: eligibilitySnapshot.sender.emailVerified,
            phoneVerified: eligibilitySnapshot.sender.phoneVerified,
            kycVerified: eligibilitySnapshot.sender.kycVerified,
            accountStatus: eligibilitySnapshot.sender.accountStatus,
          },
        },
      },
      flagged: false,
      flagReason: "",
      transactionId: tx._id,
      ip: req.ip,
    }).catch((err) => {
      /**
       * ⚠️ DÉFAUT CORRIGÉ LE 2026-09-23 (règle B.1).
       *
       * C'était un `.catch(() => {})` nu. L'invariant A.4 exige que toute
       * écriture financière soit AUDITABLE ; ce catch muet rendait l'absence
       * d'audit indiscernable de sa présence — personne n'aurait su qu'il
       * manquait. Le même défaut avait déjà été corrigé dans
       * `initiateInternal`, il avait survécu ici.
       *
       * On ne relève PAS l'erreur : l'audit est posté après le commit, la
       * transaction est acquise, et échouer ici rendrait un 500 pour un
       * virement réussi. On la rend VISIBLE, seule chose utile à ce stade.
       */
      logger?.error?.("[TX-CORE] écriture du journal d'audit ÉCHOUÉE", {
        marqueur: "AUDIT_LOG_LOST",
        transactionId: tx._id.toString(),
        reference: tx.reference,
        message: err?.message || String(err),
        consequence:
          "mouvement d'argent sans entrée au journal d'audit (invariant A.4)",
      });
    });

    /* ======================================================================
     * STEP-UP CLIENT — on ne refuse pas, ON DEMANDE
     * ======================================================================
     *
     * Même raisonnement que dans `initiateInternal` : `pending_review`
     * retenait le virement sans prévenir le client ni lui demander quoi que
     * ce soit. L'opérateur héritait d'un dossier vide.
     *
     * ⚠️ SANS `await`, et APRÈS le commit. La transaction est acquise ; faire
     * échouer la réponse ici rendrait un 500 pour un virement réussi.
     */
    if (tx.status === "pending_review") {
      openStepUpReview({
        tx,
        verdict: req?.riskVerdict || null,
        ReviewCase: require("../../../models/TransactionReviewCase")(runtime.txConn),
        Notification: runtime.Notification,
        NotificationOutbox: runtime.NotificationOutbox,
        logger,
      }).catch((err) => {
        logger?.error?.("[TX-CORE] step-up client ÉCHOUÉ", {
          marqueur: "REVIEW_CASE_LOST",
          transactionId: tx._id.toString(),
          message: err?.message || String(err),
          consequence:
            "virement retenu sans demande au client ni dossier pour l'opérateur",
        });
      });
    }

    let execution = null;
    let claimLink = null;

    /**
     * EN REVUE : rien ne part (2026-12-24). Ni ordre au prestataire, ni SMS au
     * destinataire — un versement classé « à revoir » partait quand même.
     * L'approbation de l'équipe reprend ici (`risk/reviewDecision`).
     */
    const underReview = tx.status === "pending_review";

    if (underReview) {
      logger.info("[TX-CORE][OUTBOUND] versement retenu pour revue", {
        transactionId: tx._id.toString(),
        flow,
      });
    } else if (claimToken) {
      /**
       * TRANSFERT VERS UN TIERS : rien ne part chez le prestataire. Le lien est
       * envoyé au destinataire (aucun SMS en simulation), et c'est sa
       * réclamation — code + réponse — qui lancera le versement
       * (`transferClaims/claimService.claim`).
       */
      claimLink = await claimService.sendLinkAfterCommit({
        tx,
        token: claimToken,
        recipientPhoneE164: claimPhoneE164,
        senderName: senderUser?.fullName || "",
      });
    } else {
      try {
        execution = await submitExternalExecution({
          req,
          transactionId: tx._id.toString(),
        });
      } catch (e) {
        logger.error("[TX-CORE][OUTBOUND] provider submission failed", {
          transactionId: tx._id.toString(),
          flow,
          message: e.message,
          status: e.status,
        });
      }
    }

      /**
       * ⚠️ MESURE, APRÈS COUP, SANS `await` DE CONSÉQUENCE.
       *
       * `observeTransactionDoc` n'a ni retour ni exception possible : elle est
       * enveloppée d'un `try/catch` interne et retombe sur un objet inerte tant
       * que le registre n'est pas posé. « Une métrique qui fait échouer un
       * virement est un défaut bien pire que l'absence de métrique. »
       *
       * Sans cet appel, `transactions_total` restait VIDE pour les trois rails
       * — défaut mesuré le 2026-09-23 : la fonction existait, était testée, et
       * n'était appelée depuis aucun chemin de production.
       */
    getTxMetrics().observeTransactionDoc(tx);

    return res.status(201).json({
      success: true,
      transactionId: tx._id.toString(),
      reference: tx.reference,
      flow: tx.flow,
      status: execution?.status || tx.status,
      providerStatus: execution?.providerStatus || tx.providerStatus,
      providerReference:
        execution?.providerReference || tx.providerReference || null,
      // Authentification demandée au titulaire (3-D Secure) — `next_action`.
      nextAction: execution?.nextAction || null,
      securityQuestion: q,
      // Réclamation : le destinataire doit encore confirmer par son lien.
      awaitingRecipient: Boolean(claimToken),
      recipientPhoneLast4: claimToken ? String(claimPhoneE164).slice(-4) : null,
      claimLinkSent: claimLink?.sent === true,
      autoCancelAt: tx.autoCancelAt || null,
      autoCancelAfterDays: getAutoCancelAfterDays(),
      pricing: {
        feeSource: pricingCtx.feeSourceStd,
        feeSourceCurrency: currencySourceISO,
        netFrom: pricingCtx.netFrom,
        netTo: pricingCtx.amountTargetStd,
        targetCurrency: currencyTargetISO,
        marketRate: pricingCtx.pricingSnapshot?.result?.marketRate ?? null,
        appliedRate: pricingCtx.pricingSnapshot?.result?.appliedRate ?? null,
      },
      // Montants de l'utilisateur, jamais la comptabilité de PayNoval : voir
      // `shared/pricing.buildInitiationMoney` (2026-09-16).
      money: buildInitiationMoney({
        sourceAmount: pricingCtx.amountSourceStd,
        sourceCurrency: currencySourceISO,
        feeAmount: pricingCtx.feeSourceStd,
        targetAmount: pricingCtx.amountTargetStd,
        targetCurrency: currencyTargetISO,
        rate: pricingCtx.rateUsed,
      }),
      fundsReserved: true,
      externalRecipient: redactSensitiveFields(externalRecipientMeta),
    });
  } catch (err) {
    logger.error("[TX-CORE][OUTBOUND] initiate failed", {
      message: err.message,
      code: err.code || null,
      details: err.details || null,
      status: err.status || err.statusCode || 500,
      flow: safeResolveFlow(req.body),
    });

    await safeAbort(session);
    await reopenRefusedQuote({ err, req });
    next(err);
  } finally {
    await safeEndSession(session);
  }
}

/**
 * UN DÉPÔT « À REVOIR » N'EST PAS LANCÉ (2026-12-24). Le verdict était ignoré :
 * la demande partait chez l'opérateur. Comme un rechargement refusé chez Revolut :
 * rien n'est débité, le client réessaie plus tard, et l'alerte est déjà au
 * journal AML pour l'équipe. Une mise en attente ne servirait pas : la demande
 * de code de l'opérateur ne vit que quelques minutes. Phrase neutre, sans motif.
 */
function assertDepositNotUnderReview({ verdict, mode }) {
  if (verdict?.band !== "review" || mode === "sandbox") return;
  throw createError(403, "Ce dépôt ne peut pas être réalisé pour le moment. Rien n'a été débité.", {
    code: "DEPOSIT_NOT_ACCEPTED",
  });
}

/**
 * PLAFOND D'UN DÉPÔT, REVÉRIFIÉ APRÈS ÉCRITURE ET AVANT L'OPÉRATEUR. Des dépôts
 * simultanés passent tous le premier contrôle, aucun n'étant encore écrit. Ici
 * chacun est écrit : le dernier voit tous les autres, et ne part pas s'il dépasse.
 */
async function assertDepositWithinLimits({
  tx,
  userId,
  operation,
  rail,
  currency,
  amount,
  limits = getLimitService(),
  notify = notifyTransactionEvent,
}) {
  try {
    await limits.assertWithinLimits({ userId, operation, rail, currency, amount, transactionId: tx._id });
  } catch (err) {
    // Rien n'est parti chez l'opérateur : on ferme la ligne, le plafond est rendu.
    const now = new Date();
    assertTransition(tx.status, "failed");
    tx.status = "failed";
    tx.providerStatus = "NOT_SUBMITTED_LIMIT";
    tx.failure = { failedAt: now, providerResult: "NOT_SUBMITTED", reason: String(err?.code || "LIMIT") };
    await tx.save();
    await notify(tx, "failed", null, currency);
    throw err;
  }
}

async function initiateInboundExternal(req, res, next) {
  const session = await startTxSession();

  try {

    const body = req.body || {};
    const flow = resolveExternalFlow(body);

    if (!isInboundExternalFlow(flow)) {
      throw createError(400, "Flow collection externe invalide");
    }

    // A collection is a deposit; any other declared type is refused.
    const operationType = typeOperationPourSens(resoudreTypeExterne(body), "inbound");

    const { amount, description = "", country, metadata = {}, meta = {} } = body;

    if (description && description.length > MAX_DESC_LENGTH) {
      throw createError(400, "Description trop longue");
    }

    const receiverId = String(req.user?.id || req.user?._id || "").trim();

    if (!receiverId) {
      throw createError(401, "Utilisateur non authentifié");
    }

    const amt = toFloat(amount ?? body.amountSource);

    if (!Number.isFinite(amt) || amt <= 0) {
      throw createError(400, "Montant invalide");
    }

    await validationService.validateTransactionAmount({ amount: amt });

    /**
     * PHASE 1 — PRÉPARATION, HORS TRANSACTION.
     *
     * Même motif que le volet sortant : `buildPricingContext()` interroge la
     * passerelle en HTTP (12 s de délai d'attente). Aucun appel réseau ne
     * doit se trouver à l'intérieur d'une transaction Mongo.
     */


    const receiverUser = await User.findById(receiverId)
      .select(USER_CORRIDOR_SELECT)
      .lean()
      .session(null);

    if (!receiverUser) {
      throw createError(403, "Utilisateur invalide");
    }

    const receiverEligibility = assertUserCanTransact(receiverUser, {
      roleLabel: "destinataire",
      codePrefix: "RECEIVER",
    });

    assertDepositNotUnderReview({ verdict: req?.riskVerdict, mode: resolveUserMode(receiverUser) });

    const eligibilitySnapshot = buildInboundEligibilitySnapshot({
      req,
      receiverUser,
      receiverEligibility,
    });

    const provider = resolveProviderForFlow(flow, body);
    const externalSourceMeta = buildRecipientExternalMeta(flow, body);

    // Interac (2026-12-16) : demande d'argent aux coordonnées VÉRIFIÉES du profil.
    assertInteracOpenFor(flow, receiverUser);
    const interacContact = INTERAC_FLOWS.includes(flow) ? interacContactOf(receiverUser) : null;

    const {
      country: resolvedCountry,
      fromCountry,
      toCountry,
    } = resolveCountries(body, country);

    /**
     * DÉPÔT ⇒ DEPUIS LE NUMÉRO DU COMPTE SEULEMENT (2026-12-26), avant tout prix
     * et toute écriture. Le payeur est donc le titulaire : c'est SON nom qui part
     * chez l'opérateur, jamais « Source externe » ni un nom reçu dans le corps.
     */
    const isMobileMoneyCollection = flow === INBOUND_EXTERNAL_FLOWS.MOBILEMONEY_COLLECTION_TO_PAYNOVAL;
    assertDepositFromOwnPhone({
      isMobileMoneyCollection,
      payerPhone: externalSourceMeta.phoneNumber,
      payerCountry: fromCountry || resolvedCountry,
      user: receiverUser,
    });
    const payerName = isMobileMoneyCollection
      ? requireAccountHolderName(receiverUser, "dépôt")
      : sanitize(realNameOf(body.senderName, body.accountHolder, body.cardHolder), 100) || null;

    let { currencySourceISO, currencyTargetISO } = resolveCurrencies({
      body,
      normCur,
      country: resolvedCountry,
    });

    currencySourceISO = normalizeCurrency(currencySourceISO);
    currencyTargetISO = normalizeCurrency(currencyTargetISO);

    const requestedSourceCountry =
      body.fromCountry ||
      body.sourceCountry ||
      body.country ||
      fromCountry ||
      resolvedCountry ||
      "";

    const requestedTargetCountry =
      body.toCountry ||
      body.destinationCountry ||
      body.targetCountry ||
      "";

          const corridorLock = validateInboundExternalCorridor({
      flow,
      body,
      receiverUser,
      fromCountry: requestedSourceCountry,
      toCountry: requestedTargetCountry || toCountry || "",
      currencySource: currencySourceISO,
      currencyTarget: currencyTargetISO,
    });

    currencySourceISO = corridorLock.lockedSourceCurrency;
    currencyTargetISO = corridorLock.lockedTargetCurrency;

    if (!currencySourceISO) {
      throw createError(400, "Devise source introuvable");
    }

    if (!currencyTargetISO) {
      throw createError(400, "Devise destination introuvable");
    }

    // The initiator of a deposit is the account holder; the payer is external.
    await validationService.detectBasicFraud({
      initiator: receiverId,
      flow,
      amount: amt,
      currency: currencySourceISO,
    });

    req.body.senderCurrencyCode = currencySourceISO;
    req.body.localCurrencyCode = currencyTargetISO;
    req.body.senderCurrencySymbol = currencySourceISO;
    req.body.localCurrencySymbol = currencyTargetISO;

    req.body.currencySource = currencySourceISO;
    req.body.currencyTarget = currencyTargetISO;
    req.body.fromCurrency = currencySourceISO;
    req.body.toCurrency = currencyTargetISO;

    req.body.fromCountry = corridorLock.lockedSourceCountry;
    req.body.toCountry = corridorLock.lockedTargetCountry;
    req.body.sourceCountry = corridorLock.lockedSourceCountry;
    req.body.targetCountry = corridorLock.lockedTargetCountry;
    req.body.destinationCountry = corridorLock.lockedTargetCountry;
    req.body.country = corridorLock.lockedTargetCountry;

    req.body.description = sanitize(description);

    const pricingCtx = await buildPricingContext({
      req,
      body,
      amount: amt,
      country: req.body.country,
      provider,
      currencySourceISO,
      currencyTargetISO,
    });

    // Montant que le client PAIERA chez son opérateur : refusé avant toute écriture.
    if (flow === INBOUND_EXTERNAL_FLOWS.MOBILEMONEY_COLLECTION_TO_PAYNOVAL) {
      await assertOperatorAmount({
        operation: "DEPOSIT",
        provider,
        operator: externalSourceMeta.operator || provider,
        mode: resolveUserMode(receiverUser),
        country: corridorLock.lockedSourceCountry,
        currency: currencySourceISO,
        amount: pricingCtx.amountSourceStd,
      });
    }

    // Toujours du serveur : la référence rattache webhooks et support.
    const reference = await generateTransactionRef();

    const amlSnapshot = req.aml || null;
    const treasurySeed = resolveFeesTreasurySeed();
    const autoCancelFields = buildAutoCancelFields();

    const txMetaBase = {
      ...clientAnnotations(meta),
      ...buildExternalMeta({
        receiverUser,
        body: req.body,
        extra: {
          entry: "external_collection.pending",
          requestOrigin: "tx-core",
          externalSource: externalSourceMeta,
          description: sanitize(description),
          corridorLock: corridorLock.snapshot,
          effectivePricingId:
            body.effectivePricingId ||
            body.pricingLockId ||
            body.pricingId ||
            body.quoteId ||
            null,
          autoCancelAt: autoCancelFields.autoCancelAt,
          autoCancelAfterDays: getAutoCancelAfterDays(),
        },
      }),
    };

    const txMeta = mergeEligibilityMetadata(txMetaBase, eligibilitySnapshot);

    const txMetadataBase = {
      ...clientAnnotations(metadata),
      ...buildExternalMetadata({
        flow,
        provider,
        body: req.body,
        extra: {
          externalSource: externalSourceMeta,
          ...(interacContact ? { interacContact } : {}),
          corridorLock: corridorLock.snapshot,
          autoCancelAt: autoCancelFields.autoCancelAt,
          autoCancelAfterDays: getAutoCancelAfterDays(),
        },
      }),
      corridorLock: corridorLock.snapshot,
      autoCancelAt: autoCancelFields.autoCancelAt,
      autoCancelAfterDays: getAutoCancelAfterDays(),
    };

    const txMetadata = mergeEligibilityMetadata(
      txMetadataBase,
      eligibilitySnapshot
    );

    /**
     * Le repli valait « stripe » : rail retiré le 2026-09-08, dont l'adapter a
     * été supprimé. Toute alimentation par carte y retombait dès que `provider`
     * n'était pas exactement « visa_direct ».
     */
    const fundsValue =
      flow === INBOUND_EXTERNAL_FLOWS.MOBILEMONEY_COLLECTION_TO_PAYNOVAL
        ? "mobilemoney"
        : "visa_direct";

    /**
     * PHASE 2 — UNITÉ DE TRAVAIL, REJOUABLE.
     *
     * Encaissement entrant : aucun fonds n'est encore réservé ici, la
     * transaction ne couvre que la création du document et la mise en file
     * de l'événement — les deux doivent tenir ou tomber ensemble.
     */
    const tx = await runInTransaction(session, async (sess) => {
      const sessOpts = maybeSessionOpts(sess);

      const [tx] = await Transaction.create(
        [
          {
            mode: resolveUserMode(receiverUser),
            userId: receiverUser._id,
            internalImported: false,

            flow,
            operationKind: "transfer",
            operationType,
            initiatedBy: "user",
            context: "external_collection",
            contextId: null,

            reference,
            idempotencyKey: resolvePersistedIdempotencyKey(req, body) || null,

            sender: null,
            receiver: receiverUser._id,

            senderName: payerName,
            senderEmail: null,
            nameDestinataire: receiverUser.fullName,
            recipientEmail: receiverUser.email,

            destination: "paynoval",
            funds: fundsValue,
            provider,
            operator:
              body.operator || body.operatorName || txMetadata?.provider || null,
            country: sanitize(corridorLock.lockedTargetCountry),

            amount: dec2(pricingCtx.amountSourceStd),
            transactionFees: dec2(pricingCtx.feeSourceStd),
            netAmount: dec2(pricingCtx.netFrom),
            exchangeRate: decRate(pricingCtx.rateUsed),
            localAmount: dec2(pricingCtx.amountTargetStd),

            senderCurrencySymbol: currencySourceISO,
            localCurrencySymbol: currencyTargetISO,

            amountSource: dec2(pricingCtx.amountSourceStd),
            amountTarget: dec2(pricingCtx.amountTargetStd),
            feeSource: dec2(pricingCtx.feeSourceStd),
            fxRateSourceToTarget: decRate(pricingCtx.rateUsed),
            currencySource: currencySourceISO,
            currencyTarget: currencyTargetISO,

            money: {
              source: {
                amount: pricingCtx.amountSourceStd,
                currency: currencySourceISO,
              },
              feeSource: {
                amount: pricingCtx.feeSourceStd,
                currency: currencySourceISO,
              },
              target: {
                amount: pricingCtx.amountTargetStd,
                currency: currencyTargetISO,
              },
              fxRateSourceToTarget: pricingCtx.rateUsed,
            },

            pricingSnapshot: normalizePricingSnapshot(pricingCtx.pricingSnapshot),
            pricingRuleApplied:
              pricingCtx.pricingSnapshot?.ruleApplied || null,
            pricingFxRuleApplied:
              pricingCtx.pricingSnapshot?.fxRuleApplied || null,

            feeSnapshot: {
              fee: pricingCtx.feeSourceStd,
              netAfterFees: pricingCtx.netFrom,
              convertedNetAfterFees: pricingCtx.amountTargetStd,
              exchangeRate: pricingCtx.rateUsed,
              pricingDebug: pricingCtx.pricingSnapshot?.debug || null,
            },
            feeActual: null,
            feeId: null,

            treasuryRevenue: pricingCtx.treasuryRevenue,
            treasuryRevenueCredited: false,
            treasuryRevenueCreditedAt: null,
            treasuryUserId: treasurySeed.treasuryUserId,
            treasurySystemType: treasurySeed.treasurySystemType,
            treasuryLabel: treasurySeed.treasuryLabel,

            securityQuestion: null,
            securityAnswerHash: null,
            securityCode: null,

            amlSnapshot,
            amlStatus: amlSnapshot?.status || "passed",

            description: sanitize(description),
            orderId: sanitize(String(body.orderId || "")).slice(0, 64) || null,

            metadata: txMetadata,
            meta: txMeta,

            status: "processing",
            // Posée par le prestataire, jamais par le client.
            providerReference: null,
            providerStatus: "AWAITING_PROVIDER_PAYMENT",

            ...autoCancelFields,

            fundsReserved: false,
            fundsReservedAt: null,
            fundsCaptured: false,
            fundsCapturedAt: null,
            beneficiaryCredited: false,
            beneficiaryCreditedAt: null,
            reserveReleased: false,
            reserveReleasedAt: null,
            reversedAt: null,
            executedAt: null,
            attemptCount: 0,
            lastAttemptAt: null,
            lockedUntil: null,
          },
        ],
        sessOpts
      );

      await notifyTransactionEvent(tx, "processing", sess, currencyTargetISO);

      return tx;
    });

    /**
     * Journal d'audit : après le commit. Un rejeu du corps le dupliquerait.
     */
    logTransaction({
      userId: receiverId,
      type: "initiate",
      provider,
      amount: pricingCtx.amountSourceStd,
      currency: currencySourceISO,
      toEmail: receiverUser.email,
      details: {
        transactionId: tx._id.toString(),
        reference: tx.reference,
        flow,
        corridorLock: corridorLock.snapshot,
        autoCancelAt: tx.autoCancelAt || null,
        eligibility: {
          receiver: {
            emailVerified: eligibilitySnapshot.receiver.emailVerified,
            phoneVerified: eligibilitySnapshot.receiver.phoneVerified,
            kycVerified: eligibilitySnapshot.receiver.kycVerified,
            accountStatus: eligibilitySnapshot.receiver.accountStatus,
          },
        },
      },
      flagged: false,
      flagReason: "",
      transactionId: tx._id,
      ip: req.ip,
    }).catch((err) => {
      /**
       * ⚠️ DÉFAUT CORRIGÉ LE 2026-09-23 (règle B.1).
       *
       * C'était un `.catch(() => {})` nu. L'invariant A.4 exige que toute
       * écriture financière soit AUDITABLE ; ce catch muet rendait l'absence
       * d'audit indiscernable de sa présence — personne n'aurait su qu'il
       * manquait. Le même défaut avait déjà été corrigé dans
       * `initiateInternal`, il avait survécu ici.
       *
       * On ne relève PAS l'erreur : l'audit est posté après le commit, la
       * transaction est acquise, et échouer ici rendrait un 500 pour un
       * virement réussi. On la rend VISIBLE, seule chose utile à ce stade.
       */
      logger?.error?.("[TX-CORE] écriture du journal d'audit ÉCHOUÉE", {
        marqueur: "AUDIT_LOG_LOST",
        transactionId: tx._id.toString(),
        reference: tx.reference,
        message: err?.message || String(err),
        consequence:
          "mouvement d'argent sans entrée au journal d'audit (invariant A.4)",
      });
    });

    await assertDepositWithinLimits({
      tx,
      userId: receiverUser._id,
      operation: operationsOfTransaction({ flow, operationType })[0],
      rail: railOfTransaction({ flow }),
      currency: currencySourceISO,
      amount: pricingCtx.amountSourceStd,
    });

    let execution = null;

    try {
      execution = await submitExternalExecution({
        req,
        transactionId: tx._id.toString(),
      });
    } catch (e) {
      logger.error("[TX-CORE][INBOUND] provider submission failed", {
        transactionId: tx._id.toString(),
        flow,
        message: e.message,
        status: e.status,
      });
    }

      /**
       * ⚠️ MESURE, APRÈS COUP, SANS `await` DE CONSÉQUENCE.
       *
       * `observeTransactionDoc` n'a ni retour ni exception possible : elle est
       * enveloppée d'un `try/catch` interne et retombe sur un objet inerte tant
       * que le registre n'est pas posé. « Une métrique qui fait échouer un
       * virement est un défaut bien pire que l'absence de métrique. »
       *
       * Sans cet appel, `transactions_total` restait VIDE pour les trois rails
       * — défaut mesuré le 2026-09-23 : la fonction existait, était testée, et
       * n'était appelée depuis aucun chemin de production.
       */
    getTxMetrics().observeTransactionDoc(tx);

    return res.status(201).json({
      success: true,
      transactionId: tx._id.toString(),
      reference: tx.reference,
      flow: tx.flow,
      status: execution?.status || tx.status,
      providerStatus: execution?.providerStatus || tx.providerStatus,
      providerReference:
        execution?.providerReference || tx.providerReference || null,
      // Authentification demandée au titulaire (3-D Secure) — `next_action`.
      nextAction: execution?.nextAction || null,
      autoCancelAt: tx.autoCancelAt || null,
      autoCancelAfterDays: getAutoCancelAfterDays(),
      pricing: {
        feeSource: pricingCtx.feeSourceStd,
        feeSourceCurrency: currencySourceISO,
        netFrom: pricingCtx.netFrom,
        netTo: pricingCtx.amountTargetStd,
        targetCurrency: currencyTargetISO,
        marketRate: pricingCtx.pricingSnapshot?.result?.marketRate ?? null,
        appliedRate: pricingCtx.pricingSnapshot?.result?.appliedRate ?? null,
      },
      // Montants de l'utilisateur, jamais la comptabilité de PayNoval : voir
      // `shared/pricing.buildInitiationMoney` (2026-09-16).
      money: buildInitiationMoney({
        sourceAmount: pricingCtx.amountSourceStd,
        sourceCurrency: currencySourceISO,
        feeAmount: pricingCtx.feeSourceStd,
        targetAmount: pricingCtx.amountTargetStd,
        targetCurrency: currencyTargetISO,
        rate: pricingCtx.rateUsed,
      }),
      externalSource: redactSensitiveFields(externalSourceMeta),
      message: "Demande créée. En attente de confirmation provider.",
    });
  } catch (err) {
    logger.error("[TX-CORE][INBOUND] initiate failed", {
      message: err.message,
      code: err.code || null,
      details: err.details || null,
      status: err.status || err.statusCode || 500,
      flow: safeResolveFlow(req.body),
    });

    await safeAbort(session);
    next(err);
  } finally {
    await safeEndSession(session);
  }
}

module.exports = {
  initiateOutboundExternal,
  initiateInboundExternal,
  // pour les tests
  _assertInteracOpenFor: assertInteracOpenFor,
  assertDepositNotUnderReview,
  assertDepositWithinLimits,
};