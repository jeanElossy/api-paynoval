// File: src/services/transactions/handlers/initiateInternal.js
"use strict";

const createError = require("http-errors");
const {
  USER_MODE_FIELDS,
  isCounterpartyInScope,
  resolveUserMode,
} = require("../../../utils/accountMode");
const { getTxMetrics } = require("../../txMetrics");
const runtime = require("../shared/runtime");
const { reservePromotion } = require("../../promotions/promotionRedemption");
const { openStepUpReview } = require("../../risk/stepUpReview");
const { getLimitService } = require("../../limits/limitService");
const { assertPaymentCode, isPaymentCodeEnforced } = require("../../security/paymentCode");
const { hasPaidReceiver } = require("../../security/knownPayee");
const { operationsOfTransaction, railOfTransaction } = require("../../limits/limitUsage");
const { publishDomainEvent } = require("../../events/publisher");

const { notifyTransactionEvent } = require("../transactionNotificationService");
const { resolvePersistedIdempotencyKey } = require("../../../utils/idempotencyKeys");
const logger = require("../../../utils/logger");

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

const {
  pickBodyPricingInput,
  resolvePricingPayload,
  reopenRefusedQuote,
  extractPricingBundle,
  buildInitiationMoney,
} = require("../shared/pricing");

const {
  normalizeCurrency,
  validateInternalPaynovalCorridor,
} = require("./corridorValidation");

const {
  assertUserCanTransact,
  assertUserCanReceiveInternalTransfer,
  buildEligibilitySnapshot,
  mergeEligibilityMetadata,
} = require("../shared/transactionEligibility");

const DEFAULT_FEES_TREASURY_SYSTEM_TYPE = "FEES_TREASURY";
const DEFAULT_FEES_TREASURY_LABEL = "PayNoval Fees Treasury";
const DEFAULT_AUTO_CANCEL_AFTER_DAYS = 7;

const USER_CORRIDOR_SELECT = [
  "_id",
  ...USER_MODE_FIELDS,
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

function norm(v) {
  return String(v || "").trim().toLowerCase();
}

function upperSanitized(v) {
  return sanitize(v || "").toUpperCase();
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function buildSafeMeta(...parts) {
  return Object.assign({}, ...parts.map((p) => (isPlainObject(p) ? p : {})));
}

function normalizeStatus(status) {
  return String(status || "")
    .trim()
    .replace(/\s+/g, "_")
    .toLowerCase();
}

function getAutoCancelAfterDays() {
  const raw = Number(
    process.env.TX_AUTO_CANCEL_AFTER_DAYS || DEFAULT_AUTO_CANCEL_AFTER_DAYS
  );

  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_AUTO_CANCEL_AFTER_DAYS;
  }

  return Math.max(1, Math.floor(raw));
}

function buildAutoCancelAt(fromDate = new Date()) {
  const base = fromDate instanceof Date ? fromDate : new Date();
  const days = getAutoCancelAfterDays();

  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

function isAutoCancellableStatus(status) {
  const s = normalizeStatus(status);

  return [
    "pending",
    "pendingvalidation",
    "pending_validation",
    "initiated",
    "awaiting_validation",
    "awaiting_confirmation",
    "processing",
  ].includes(s);
}

function buildAutoCancelFields(status = "pending") {
  if (!isAutoCancellableStatus(status)) {
    return {
      autoCancelAt: null,
      autoCancelledAt: null,
      autoCancelReason: "",
      autoCancelLockAt: null,
      autoCancelWorkerId: "",
      lastAutoCancelError: "",
    };
  }

  return {
    autoCancelAt: buildAutoCancelAt(),
    autoCancelledAt: null,
    autoCancelReason: "",
    autoCancelLockAt: null,
    autoCancelWorkerId: "",
    lastAutoCancelError: "",
  };
}

function safeLog(level, message, meta = {}) {
  try {
    const payload = isPlainObject(meta) ? meta : {};
    const logger = runtime.logger;

    if (logger && typeof logger[level] === "function") {
      logger[level](message, payload);
      return;
    }

    const line = `${message} ${JSON.stringify(payload)}`;

    if (level === "error") return console.error(line);
    if (level === "warn") return console.warn(line);

    console.log(line);
  } catch {
    console.log(message);
  }
}

function safeSessionChain(query, session) {
  return session ? query.session(session) : query;
}


function maskSecret(v) {
  return v ? "***" : undefined;
}

function resolveCountryForSource(body = {}) {
  return body.fromCountry || body.sourceCountry || "";
}

function resolveCountryForTarget(body = {}) {
  return (
    body.toCountry ||
    body.destinationCountry ||
    body.targetCountry ||
    body.country ||
    ""
  );
}

/**
 * Identifiant du devis accepté, quel que soit l'alias employé.
 *
 * ⚠️ `pricingLockId` A ÉTÉ AJOUTÉ LE 2026-09-16, ET SON ABSENCE ÉTAIT UN TROU.
 *
 * Le verrou de prix rend QUATRE alias du même identifiant (`quoteId`,
 * `pricingId`, `pricingLockId`, `lockId`) — un héritage de compatibilité que
 * le mobile renvoie tel quel. Le chemin externe les acceptait tous ; celui-ci
 * en ignorait deux.
 *
 * Tant que le devis n'engageait rien, l'oubli ne se voyait pas. Depuis que le
 * prix vient du devis, un client qui n'enverrait que `pricingLockId` verrait
 * son devis ignoré et son virement recalculé — exactement le défaut qu'on
 * vient de fermer, par une porte de côté.
 */
function getEffectivePricingId(body = {}) {
  return String(
    body.effectivePricingId ||
      body.pricingLockId ||
      body.pricingId ||
      body.quoteId ||
      body.lockId ||
      body.meta?.effectivePricingId ||
      body.meta?.pricingLockId ||
      body.meta?.pricingId ||
      body.meta?.quoteId ||
      ""
  ).trim();
}

function buildDebugBody(body = {}) {
  return {
    toEmail: body?.toEmail,
    amount: body?.amount,
    amountSource: body?.amountSource,
    amountTarget: body?.amountTarget,
    feeSource: body?.feeSource,
    exchangeRate: body?.exchangeRate,
    fxRateSourceToTarget: body?.fxRateSourceToTarget,
    destination: body?.destination,
    funds: body?.funds,
    provider: body?.provider,
    method: body?.method,
    txType: body?.txType,
    country: body?.country,
    fromCountry: body?.fromCountry,
    toCountry: body?.toCountry,
    sourceCountry: body?.sourceCountry,
    destinationCountry: body?.destinationCountry,
    currency: body?.currency,
    currencySource: body?.currencySource,
    currencyTarget: body?.currencyTarget,
    senderCurrencyCode: body?.senderCurrencyCode,
    localCurrencyCode: body?.localCurrencyCode,
    pricingId: body?.pricingId,
    quoteId: body?.quoteId,
    effectivePricingId: body?.effectivePricingId,
    securityQuestion: body?.securityQuestion || body?.question,
    securityAnswer: maskSecret(body?.securityAnswer || body?.securityCode),
    recipientInfo: body?.recipientInfo,
    meta: body?.meta,
    metadata: body?.metadata,
  };
}

function resolveFeesTreasurySeed() {
  const treasurySystemType = String(
    runtime.normalizeTreasurySystemType
      ? runtime.normalizeTreasurySystemType(DEFAULT_FEES_TREASURY_SYSTEM_TYPE)
      : DEFAULT_FEES_TREASURY_SYSTEM_TYPE
  )
    .trim()
    .toUpperCase();

  return {
    treasuryUserId: null,
    treasurySystemType,
    treasuryLabel: DEFAULT_FEES_TREASURY_LABEL,
  };
}

async function initiateInternal(req, res, next) {
  let promotion = null;
  const session = await runtime.startTxSession();

  try {
    const User = runtime.User;
    const Transaction = runtime.Transaction;
    const validationService = runtime.validationService;
    const logTransaction = runtime.logTransaction;
    const normCur = runtime.normCur;
    const generateTransactionRef = runtime.generateTransactionRef;
    const reserveSenderFunds = runtime.reserveSenderFunds;
    const normalizePricingSnapshot = runtime.normalizePricingSnapshot;

    if (!User) throw createError(500, "User model indisponible");
    if (!Transaction) throw createError(500, "Transaction model indisponible");


    const body = isPlainObject(req.body) ? req.body : {};

    safeLog("info", "[TX INTERNAL] raw-body", {
      body: buildDebugBody(body),
      userId: req.user?.id || req.user?._id || null,
      ip: req.ip || null,
    });

    const {
      toEmail,
      amount,
      recipientInfo = {},
      description = "",
      securityQuestion,
      securityAnswer,
      question,
      securityCode,
      destination,
      funds,
      metadata = {},
      meta = {},
    } = body;

    const fundsNorm = norm(funds);
    const destinationNorm = norm(destination);
    const providerNorm = norm(body.provider);
    const methodNorm = norm(body.method);

    const isInternalFlow =
      fundsNorm === "paynoval" &&
      destinationNorm === "paynoval" &&
      (!providerNorm || providerNorm === "paynoval") &&
      (!methodNorm || methodNorm === "paynoval" || methodNorm === "internal");

    if (!isInternalFlow) {
      throw createError(
        400,
        "initiateInternal ne supporte que le flow PayNoval vers PayNoval"
      );
    }

    const authHeader = String(req.headers?.authorization || "").trim();

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw createError(401, "Token manquant");
    }

    const senderId = String(req.user?.id || req.user?._id || "").trim();

    if (!senderId) {
      throw createError(401, "Utilisateur non authentifié");
    }

    const cleanEmail = String(toEmail || recipientInfo?.email || "")
      .trim()
      .toLowerCase();

    if (!cleanEmail || !isEmailLike(cleanEmail)) {
      throw createError(400, "Email du destinataire requis");
    }

    const q = sanitize(securityQuestion || question || "");
    const aRaw = sanitize(securityAnswer || securityCode || "");

    if (!q || !aRaw) {
      throw createError(400, "securityQuestion + securityAnswer requis");
    }

    if (description && String(description).length > MAX_DESC_LENGTH) {
      throw createError(400, "Description trop longue");
    }

    const amt = toFloat(amount ?? body.amountSource);

    if (!Number.isFinite(amt) || amt <= 0) {
      throw createError(400, "Montant invalide");
    }

    await validationService.validateTransactionAmount({ amount: amt });

    await validationService.detectBasicFraud({
      initiator: senderId,
      receiverEmail: cleanEmail,
      flow: "PAYNOVAL_INTERNAL_TRANSFER",
      amount: amt,
      currency:
        body.senderCurrencyCode ||
        body.currencySource ||
        body.senderCurrencySymbol ||
        body.fromCurrency ||
        body.currency ||
        null,
    });

    /**
     * PHASE 1 — PRÉPARATION, HORS TRANSACTION.
     *
     * `resolvePricingPayload()` rend le prix ACCEPTÉ par l'utilisateur : il
     * consomme le devis désigné par `quoteId` (2026-09-16) et, à défaut, calcule
     * dans le processus — le domaine des prix appartient à Tx-Core depuis le
     * 2026-09-10 (`services/pricing/`). Il n'y a plus d'appel réseau ici.
     *
     * ⚠️ La séparation des phases reste néanmoins obligatoire, et pour une
     * raison qui n'a pas disparu avec le saut réseau : le devis lit la base
     * de tarification et peut attendre un taux de change. Toute attente
     * placée DANS une transaction Mongo tient ses verrous pendant sa durée,
     * et au-delà de `transactionLifetimeLimitSeconds` (60 s par défaut) le
     * serveur tue la transaction sous nos pieds.
     *
     * Les lectures de profil se font donc sans session — elles ne servent
     * qu'à valider. L'écriture, elle, est atomique en phase 2.
     */
    const activeSession = null;

    let senderQuery = User.findById(senderId).select(USER_CORRIDOR_SELECT);

    let receiverQuery = User.findOne({
      email: cleanEmail,
      isDeleted: { $ne: true },
    }).select(USER_CORRIDOR_SELECT);

    senderQuery = safeSessionChain(senderQuery, activeSession).lean();
    receiverQuery = safeSessionChain(receiverQuery, activeSession).lean();

    const [senderUser, receiver] = await Promise.all([
      senderQuery,
      receiverQuery,
    ]);

    if (!senderUser) {
      throw createError(403, "Utilisateur invalide");
    }

    /**
     * Un compte d'un autre mode — ou, en simulation, d'un autre jeu de démo —
     * est INTROUVABLE, exactement comme un compte inexistant : le message ne
     * doit pas révéler qu'il existe ailleurs (`utils/accountMode.js`).
     */
    if (!receiver || !isCounterpartyInScope(senderUser, receiver)) {
      throw createError(404, "Destinataire introuvable");
    }

    if (String(receiver._id) === senderId) {
      throw createError(400, "Auto-transfert impossible");
    }

    const senderEligibility = assertUserCanTransact(senderUser, {
      roleLabel: "expéditeur",
      codePrefix: "SENDER",
    });

    const receiverEligibility = assertUserCanReceiveInternalTransfer(receiver, {
      roleLabel: "destinataire",
      codePrefix: "RECEIVER",
    });

    const eligibilitySnapshot = {
      requester:
        req.transactionEligibility?.user ||
        senderEligibility.snapshot ||
        buildEligibilitySnapshot(senderUser),
      sender: senderEligibility.snapshot || buildEligibilitySnapshot(senderUser),
      receiver:
        receiverEligibility.snapshot || buildEligibilitySnapshot(receiver),
    };

    const sourceCountryRaw = resolveCountryForSource(body);
    const targetCountryRaw = resolveCountryForTarget(body);

    let currencySourceISO =
      normCur(
        body.senderCurrencyCode ||
          body.currencySource ||
          body.fromCurrency ||
          body.senderCurrencySymbol ||
          body.currency,
        sourceCountryRaw
      ) ||
      upperSanitized(
        body.senderCurrencyCode ||
          body.currencySource ||
          body.fromCurrency ||
          body.senderCurrencySymbol ||
          body.currency
      );

    let currencyTargetISO =
      normCur(
        body.localCurrencyCode ||
          body.currencyTarget ||
          body.toCurrency ||
          body.localCurrencySymbol,
        targetCountryRaw
      ) ||
      upperSanitized(
        body.localCurrencyCode ||
          body.currencyTarget ||
          body.toCurrency ||
          body.localCurrencySymbol
      );

    currencySourceISO = normalizeCurrency(currencySourceISO);
    currencyTargetISO = normalizeCurrency(currencyTargetISO);

    const corridorLock = validateInternalPaynovalCorridor({
      sender: senderUser,
      receiver,
      sourceCountry: sourceCountryRaw,
      targetCountry: targetCountryRaw,
      currencySource: currencySourceISO,
      currencyTarget: currencyTargetISO,
    });

    currencySourceISO = corridorLock.currencySource;
    currencyTargetISO = corridorLock.currencyTarget;

    const lockedSourceCountry = corridorLock.sourceCountry;
    const lockedTargetCountry = corridorLock.targetCountry;

    if (!currencySourceISO) {
      throw createError(400, "Devise source introuvable");
    }

    if (!currencyTargetISO) {
      throw createError(400, "Devise destination introuvable");
    }

    req.body.senderCurrencyCode = currencySourceISO;
    req.body.localCurrencyCode = currencyTargetISO;
    req.body.senderCurrencySymbol = currencySourceISO;
    req.body.localCurrencySymbol = currencyTargetISO;

    req.body.currencySource = currencySourceISO;
    req.body.currencyTarget = currencyTargetISO;
    req.body.fromCurrency = currencySourceISO;
    req.body.toCurrency = currencyTargetISO;

    req.body.fromCountry = lockedSourceCountry;
    req.body.sourceCountry = lockedSourceCountry;
    req.body.toCountry = lockedTargetCountry;
    req.body.destinationCountry = lockedTargetCountry;
    req.body.targetCountry = lockedTargetCountry;
    req.body.country = lockedTargetCountry;

    req.body.funds = "paynoval";
    req.body.destination = "paynoval";
    req.body.provider = "paynoval";
    req.body.method = "INTERNAL";

    const effectivePricingId = getEffectivePricingId(body);

    const pricingInput = pickBodyPricingInput({
      ...body,
      ...req.body,
      amount: amt,
      funds: "paynoval",
      destination: "paynoval",
      provider: "paynoval",
      method: "INTERNAL",
      txType: body.txType || "TRANSFER",
      fromCurrency: currencySourceISO,
      toCurrency: currencyTargetISO,
      fromCountry: lockedSourceCountry,
      toCountry: lockedTargetCountry,
      pricingId: body.pricingId || undefined,
      quoteId: body.quoteId || undefined,
      effectivePricingId: effectivePricingId || undefined,
    });

    let pricingPayload;

    try {
      /**
       * Le prix vient du devis que l'utilisateur a accepté (`quoteId`), et
       * c'est lui qui sera écrit. Sans devis, le comportement dépend de
       * `PRICING_QUOTE_REQUIRED` — voir `shared/pricing.js`.
       */
      pricingPayload = await resolvePricingPayload({
        pricingInput,
        quoteId: effectivePricingId,
        userId: senderId,
        idempotencyKey: resolvePersistedIdempotencyKey(req, body),
        contexte: "internal",
      });
    } catch (e) {
      safeLog("error", "[TX INTERNAL] pricing quote error", {
        senderId,
        toEmail: cleanEmail,
        pricingInput,
        status: e?.status || e?.response?.status || null,
        code: e?.code || null,
        message: e?.message || "unknown_error",
      });

      /**
       * ⚠️ UN REFUS DE DEVIS N'EST PAS UNE PANNE DE SERVICE.
       *
       * « Ce devis a expiré » et « le service de tarification est indisponible »
       * appellent deux gestes opposés côté client : redemander un prix, ou
       * réessayer plus tard. Les fondre dans un 502 générique ferait boucler
       * l'application sur une erreur qu'un nouveau devis réglerait.
       */
      if (e?.status >= 400 && e?.status < 500) throw e;

      throw createError(502, "Service pricing indisponible");
    }

    /**
     * A promotion code lowers the fee, and so what the sender pays. The amount
     * received stays the one the quote promised.
     */
    promotion = await reservePromotion({
      code: body.promoCode,
      userId: senderId,
      bundle: extractPricingBundle(pricingPayload, pricingInput),
      currency: currencySourceISO,
    });

    const {
      pricingSnapshot,
      grossFrom,
      fee,
      netFrom,
      netTo,
      treasuryRevenue,
    } = promotion.bundle;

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
    const netFromStd = round2(netFrom);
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

    const reference = await generateTransactionRef();
    const securityAnswerHash = hashSecurityAnswer(aRaw);
    const amlSnapshot = req.aml || null;
    const treasurySeed = resolveFeesTreasurySeed();

    const safeRecipientInfo = isPlainObject(recipientInfo) ? recipientInfo : {};

    const recipientName =
      sanitize(
        safeRecipientInfo.name ||
          safeRecipientInfo.accountHolderName ||
          safeRecipientInfo.holder ||
          ""
      ) ||
      receiver.fullName ||
      cleanEmail;

    const autoCancelFields = buildAutoCancelFields("pending");

    const txMetaBase = buildSafeMeta(meta, metadata, {
      entry: "transfer.pending",
      ownerUserId: senderUser._id,
      receiverUserId: receiver._id,
      requestOrigin: "tx-core",
      flowIsolation: "internal_only",
      pricingId: body?.pricingId || null,
      quoteId: body?.quoteId || null,
      effectivePricingId: effectivePricingId || null,
      corridorLock: corridorLock.snapshot,
      autoCancelAt: autoCancelFields.autoCancelAt,
      autoCancelAfterDays: getAutoCancelAfterDays(),
    });

    const txMeta = mergeEligibilityMetadata(txMetaBase, eligibilitySnapshot);

    const txMetadataBase = buildSafeMeta(metadata, {
      provider: "paynoval",
      method: "INTERNAL",
      txType: body.txType || "TRANSFER",
      rail: "internal",
      corridorLock: corridorLock.snapshot,
      autoCancelAt: autoCancelFields.autoCancelAt,
      autoCancelAfterDays: getAutoCancelAfterDays(),
    });

    const txMetadata = mergeEligibilityMetadata(
      txMetadataBase,
      eligibilitySnapshot
    );

    const txDoc = {
      // Le mode de l'expéditeur, relu en base. Le destinataire est du même
      // mode (contrôle ci-dessus) : la transaction n'a qu'un monde.
      mode: resolveUserMode(senderUser),
      userId: senderUser._id,
      internalImported: false,

      flow: "PAYNOVAL_INTERNAL_TRANSFER",
      operationKind: "transfer",
      // PayNoval → PayNoval is always a transfer to another account.
      operationType: "TRANSFER",
      initiatedBy: "user",
      context: "paynoval_internal_transfer",
      contextId: null,

      reference,
      // En-tête OU corps : le mobile n'envoie que l'en-tête, et sans cette
      // résolution les index uniques partiels ne mordaient sur rien.
      idempotencyKey: resolvePersistedIdempotencyKey(req, body),

      sender: senderUser._id,
      receiver: receiver._id,

      senderName: senderUser.fullName,
      senderEmail: senderUser.email,
      nameDestinataire: recipientName,
      recipientEmail: cleanEmail,

      destination: "paynoval",
      funds: "paynoval",
      provider: "paynoval",
      operator: body.operator || null,
      country: sanitize(lockedTargetCountry),

      amount: dec2(amountSourceStd),
      transactionFees: dec2(feeSourceStd),
      netAmount: dec2(netFromStd),
      exchangeRate: decRate(rateUsed),
      localAmount: dec2(amountTargetStd),

      senderCurrencySymbol: currencySourceISO,
      localCurrencySymbol: currencyTargetISO,

      amountSource: dec2(amountSourceStd),
      amountTarget: dec2(amountTargetStd),
      feeSource: dec2(feeSourceStd),
      fxRateSourceToTarget: decRate(rateUsed),
      currencySource: currencySourceISO,
      currencyTarget: currencyTargetISO,

      money: {
        source: { amount: amountSourceStd, currency: currencySourceISO },
        feeSource: { amount: feeSourceStd, currency: currencySourceISO },
        target: { amount: amountTargetStd, currency: currencyTargetISO },
        fxRateSourceToTarget: rateUsed,
      },

      promotion: promotion.record,
      pricingSnapshot: normalizePricingSnapshot(pricingSnapshot),
      pricingRuleApplied: pricingSnapshot?.ruleApplied || null,
      pricingFxRuleApplied: pricingSnapshot?.fxRuleApplied || null,

      feeSnapshot: {
        fee: feeSourceStd,
        netAfterFees: netFromStd,
        convertedNetAfterFees: amountTargetStd,
        exchangeRate: rateUsed,
        pricingDebug: pricingSnapshot?.debug || null,
      },
      feeActual: null,
      feeId: null,

      treasuryRevenue,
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
      orderId: body.orderId || null,

      metadata: txMetadata,
      meta: txMeta,

      /**
       * ⚠️ ÉTAT INITIAL DÉCIDÉ PAR LE SCORE DE RISQUE.
       *
       * `amlMiddleware` s'exécute AVANT que la transaction existe : il ne peut
       * pas poser d'état, il pose son verdict sur `req.riskVerdict`. C'est ici
       * qu'il s'applique.
       *
       * `pending_review` n'est PAS un refus. Les fonds sont réservés
       * exactement comme pour un `pending` — c'est indispensable : laisser le
       * solde disponible pendant la revue permettrait de le dépenser ailleurs,
       * et la transaction deviendrait impayable au moment de sa validation.
       * Seule la CONFIRMATION attend un opérateur.
       *
       * Un 403 aurait dit « non » à un client légitime sans recours ni
       * explication. Ici il voit un virement « en cours de vérification », et
       * l'opérateur dispose d'un dossier motivé (`riskVerdict.reasons`).
       */
      status: req?.riskVerdict?.band === "review" ? "pending_review" : "pending",
      riskScore:
        typeof req?.riskVerdict?.score === "number" ? req.riskVerdict.score : null,
      riskReasons: Array.isArray(req?.riskVerdict?.reasons)
        ? req.riskVerdict.reasons
        : null,
      providerStatus: "FUNDS_RESERVED_PENDING_CONFIRMATION",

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
    };

    /**
     * PHASE 2 — UNITÉ DE TRAVAIL, REJOUABLE DE BOUT EN BOUT.
     *
     * Création de la transaction et réservation des fonds : les deux tiennent
     * ou tombent ensemble. Rien n'en sort — ni réseau, ni réponse HTTP, ni
     * journal d'audit.
     */
    const knownPayee =
      isPaymentCodeEnforced() && (await hasPaidReceiver({ Transaction, senderId: senderUser._id, receiverId: receiver._id }));

    const tx = await runtime.runInTransaction(session, async (sess) => {
      const sessOpts = runtime.maybeSessionOpts(sess);
      const txSession = sessOpts.session || null;
      const assertCode = (transactionId = null) =>
        assertPaymentCode({
          userId: senderUser._id,
          deviceId: req.device?._id,
          knownPayee,
          amount: amountSourceStd,
          currency: currencySourceISO,
          transactionId,
          idempotencyKey: resolvePersistedIdempotencyKey(req, body),
          session: txSession,
        });
      const assertWithinLimits = (transactionId = null) =>
        getLimitService().assertWithinLimits({
          userId: senderUser._id,
          operation: operationsOfTransaction(txDoc)[0],
          rail: railOfTransaction(txDoc),
          currency: currencySourceISO,
          amount: amountSourceStd,
          transactionId,
          session: txSession,
        });
      if (!txSession) {
        await assertWithinLimits();
        await assertCode();
      }

      const [tx] = await Transaction.create([txDoc], sessOpts);

      await reserveSenderFunds({
        transaction: tx,
        senderId: senderUser._id,
        amount: amountSourceStd,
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

      await tx.save(sessOpts);

      /** Outbox sous la même session : annulée avec elle le cas échéant. */
      await notifyTransactionEvent(tx, "initiated", sess, currencySourceISO);

      /**
       * ⚠️ ÉVÉNEMENT DE DOMAINE — DANS LA TRANSACTION, ET C'EST TOUT L'INTÉRÊT.
       *
       * Publier après le commit rétablirait la double écriture : le processus
       * meurt entre les deux, l'argent est réservé et AUCUN consommateur n'en
       * saura jamais rien. La surveillance de conformité ne verrait pas
       * l'opération — et rien ne le signalerait.
       *
       * Ici, l'événement et la réservation tiennent ou tombent ensemble. Le
       * relais (`services/events/relay.js`) publie ensuite sur le bus, à son
       * rythme, et peut le faire deux fois : les consommateurs dédoublonnent
       * sur `eventId`.
       *
       * Un échec de publication FAIT ÉCHOUER l'initiation, et c'est voulu
       * (règle B.2) : un virement invisible de la surveillance est un défaut de
       * conformité, pas un défaut de confort.
       */
      await publishDomainEvent(
        {
          name: "transaction.initiated.v1",
          aggregateId: String(tx._id),
          occurredAt: tx.createdAt || new Date(),
          payload: {
            transactionId: String(tx._id),
            reference: tx.reference || "",
            flow: tx.flow || "",
            rail: "paynoval",
            provider: "paynoval",
            senderId: String(tx.sender || senderId),
            receiverId: String(tx.receiver || ""),
            amount: amountSourceStd,
            currency: currencySourceISO,
            senderCountry: corridorLock?.snapshot?.senderCountry || "",
            receiverCountry: corridorLock?.snapshot?.receiverCountry || "",
            initiatedAt: (tx.createdAt || new Date()).toISOString(),
            mode: String(tx.mode || ""),
          },
        },
        sess
      );

      return tx;
    });

    /** Journal d'audit : après le commit — un rejeu le dupliquerait. */
    logTransaction({
      userId: senderId,
      type: "initiate",
      provider: "paynoval",
      amount: amountSourceStd,
      currency: currencySourceISO,
      toEmail: cleanEmail,
      details: {
        transactionId: String(tx._id),
        reference: tx.reference,
        flow: tx.flow,
        corridorLock: corridorLock.snapshot,
        autoCancelAt: tx.autoCancelAt || null,
        eligibility: {
          sender: {
            emailVerified: eligibilitySnapshot.sender.emailVerified,
            phoneVerified: eligibilitySnapshot.sender.phoneVerified,
            kycVerified: eligibilitySnapshot.sender.kycVerified,
            accountStatus: eligibilitySnapshot.sender.accountStatus,
          },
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
    })
      .then((resultat) => {
        /**
         * `logTransaction` ne LÈVE pas : elle rend `{ ok: false, error }` — voir
         * son en-tête. Sans cette lecture, le `.catch()` ci-dessous ne pourrait
         * jamais se déclencher, et le correctif serait inerte.
         */
        if (resultat && resultat.ok === false) {
          logger?.error?.("[initiateInternal] journal d'audit NON écrit", {
            marqueur: "AUDIT_LOG_LOST",
            transactionId: String(tx._id),
            reference: tx.reference,
            message: resultat.error,
            consequence:
              "mouvement d'argent sans entrée au journal d'audit (invariant 4)",
          });
        }
      })
      .catch((err) => {
      /**
       * L'invariant 4 exige que toute écriture financière soit AUDITABLE. Le
       * `.catch(() => {})` d'avant le 2026-09-03 rendait l'absence d'audit
       * indiscernable de sa présence : personne n'aurait su qu'il manquait.
       *
       * On ne relève PAS l'erreur : l'audit est posté APRÈS le commit, la
       * transaction est acquise, et la faire échouer ici rendrait un 500 pour
       * un virement réussi — ce qui pousserait le client à rejouer. On la rend
       * VISIBLE, ce qui est la seule chose utile à ce stade.
       */
      logger?.error?.("[initiateInternal] écriture du journal d'audit ÉCHOUÉE", {
        transactionId: String(tx._id),
        reference: tx.reference,
        message: err?.message || String(err),
      });
    });


    /* ======================================================================
     * STEP-UP CLIENT — on ne refuse pas, ON DEMANDE
     * ======================================================================
     *
     * `pending_review` retenait le virement sans que personne ne prévienne le
     * client ni ne lui demande quoi que ce soit : l'opérateur héritait d'un
     * dossier vide, et le client d'un virement figé sans explication. Une
     * revue sans instruction n'est pas une revue, c'est une file d'attente.
     *
     * ⚠️ APRÈS LE COMMIT, ET SANS `await`. La transaction est acquise ; faire
     * échouer la réponse ici rendrait un 500 pour un virement réussi, ce qui
     * pousserait le client à rejouer. L'erreur est rendue VISIBLE, jamais
     * remontée (même raisonnement que le journal d'audit ci-dessus).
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
        logger?.error?.("[initiateInternal] step-up client ÉCHOUÉ", {
          marqueur: "REVIEW_CASE_LOST",
          transactionId: String(tx._id),
          message: err?.message || String(err),
          consequence:
            "virement retenu sans demande au client ni dossier pour l'opérateur",
        });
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
      transactionId: String(tx._id),
      reference: tx.reference,
      flow: tx.flow,
      status: tx.status,
      providerStatus: tx.providerStatus,
      securityQuestion: q,
      autoCancelAt: tx.autoCancelAt || null,
      autoCancelAfterDays: getAutoCancelAfterDays(),
      pricing: {
        feeSource: feeSourceStd,
        feeSourceCurrency: currencySourceISO,
        netFrom: netFromStd,
        netTo: amountTargetStd,
        targetCurrency: currencyTargetISO,
        marketRate: pricingSnapshot?.result?.marketRate ?? null,
        appliedRate: pricingSnapshot?.result?.appliedRate ?? null,
      },
      /**
       * ⚠️ RÉPONSE À L'UTILISATEUR : ce qu'il paie, ce qui est réservé, ce qui
       * sera reçu — jamais la comptabilité de PayNoval (2026-09-16).
       * `pricing.feeRevenue`, `pricing.fxRevenue` et `treasuryRevenue` (revenus
       * de trésorerie, en CAD) partaient ici vers l'application ; aucun client
       * ne les lisait. Ils restent sur la transaction, pour le back-office.
       *
       * `money.source` est le montant RÉSERVÉ par le serveur : c'est la seule
       * valeur sur laquelle un client peut mettre à jour un solde affiché.
       */
      money: buildInitiationMoney({
        sourceAmount: amountSourceStd,
        sourceCurrency: currencySourceISO,
        feeAmount: feeSourceStd,
        targetAmount: amountTargetStd,
        targetCurrency: currencyTargetISO,
        rate: rateUsed,
      }),
      fundsReserved: true,
      treasuryCreditedAtInitiate: false,
      corridorLock: corridorLock.snapshot,
    });
  } catch (err) {
    // The transfer did not happen: the client keeps their code.
    await promotion?.release();

    safeLog("error", "[TX INTERNAL] failed", {
      message: err?.message,
      code: err?.code || null,
      details: err?.details || null,
      status: err?.status || err?.statusCode || 500,
      stack: err?.stack,
      body: buildDebugBody(req.body || {}),
      userId: req.user?.id || req.user?._id || null,
      ip: req.ip || null,
    });

    await runtime.safeAbort(session);
    await reopenRefusedQuote({ err, req });
    next(err);
  } finally {
    await runtime.safeEndSession(session);
  }
}

module.exports = { initiateInternal };