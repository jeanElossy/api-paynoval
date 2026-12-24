// File: services/cancellation.service.js

"use strict";

const { treasurySystemTypeForMode } = require("./treasuryRegistry");
const createError = require("http-errors");
const { getTxMetrics } = require("./txMetrics");

const runtime = require("../services/transactions/shared/runtime");
const { logTransaction, chargeCancellationFee, debitReceiverFunds, refundSenderFunds, reverseTreasuryRevenue, convertAmount, resolveTreasuryFromSystemType, normalizeTreasurySystemType, maybeSessionOpts, assertTransition } = runtime;

/**
 * Modèles liés PARESSEUSEMENT : chaque accès de propriété va chercher le
 * modèle au moment de l'usage. Les déstructurer directement résolvait la
 * connexion Mongo au chargement du fichier, ce qui rendait ce module
 * impossible à charger hors d'un serveur démarré.
 */
const { Transaction } = runtime.lazyModels(["Transaction"]);

const { notifyTransactionEvent } = require("../services/transactions/transactionNotificationService");
const { sanitize, toFloat } = require("../services/transactions/shared/helpers");

const { publishDomainEvent } = require("./events/publisher");
const { restorePromotion } = require("./promotions/promotionRedemption");
const { isReferralEligibleMode } = require("../utils/accountMode");
const { releaseHeldReserve } = require("./transactions/shared/heldReserve");
const { isRefundableTransfer, refundExecutedTransfer } = require("./refunds/executedTransferRefund");

const TxRefundRequestFactory = require("../models/TxRefundRequest");

const {
  normalizeCurrency,
  roundMoney,
  extractSenderCountryCode,
  resolveCancellationFeeRule,
} = require("../config/cancellationFees");

/** Le taux réellement appliqué se déduit des montants — il ne s'invente pas. */
const { tauxEffectif } = require("../utils/money");
const { auditLogLost } = require("./transactions/shared/auditLogLost");

const INTERNAL_FLOW = "PAYNOVAL_INTERNAL_TRANSFER";

const OUTBOUND_EXTERNAL_FLOWS = new Set([
  "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
  "PAYNOVAL_TO_CARD_PAYOUT",
]);

const FEES_TREASURY_SYSTEM_TYPE = "FEES_TREASURY";
const FEES_TREASURY_LABEL = "PayNoval Fees Treasury";

const FEES_TREASURY_DEFAULT_CURRENCY = String(
  process.env.FEES_TREASURY_DEFAULT_CURRENCY || "CAD"
)
  .trim()
  .toUpperCase();

const ADMIN_CANCEL_REFUND_STATUS = String(
  process.env.TX_CANCEL_REFUND_STATUS || "cancelled"
)
  .trim()
  .toLowerCase();

function getRefundRequestModel() {
  const conn = Transaction?.db || undefined;
  return TxRefundRequestFactory(conn);
}

function isInternalTransfer(tx) {
  return tx?.flow === INTERNAL_FLOW;
}

function isOutboundExternalPayout(tx) {
  return OUTBOUND_EXTERNAL_FLOWS.has(String(tx?.flow || ""));
}

function resolveFeesTreasuryMeta(tx) {
  // En simulation, la trésorerie fictive, toujours : l'environnement de simulation
  // n'a aucune trésorerie réelle, et un identifiant stocké n'y fait pas foi.
  const sandbox = tx?.mode === "sandbox";
  const treasurySystemType = normalizeTreasurySystemType(
    sandbox
      ? treasurySystemTypeForMode(tx?.treasurySystemType || FEES_TREASURY_SYSTEM_TYPE, "sandbox")
      : tx?.treasurySystemType || FEES_TREASURY_SYSTEM_TYPE
  );

  const treasuryUserId = String(
    (sandbox ? null : tx?.treasuryUserId) ||
      resolveTreasuryFromSystemType(treasurySystemType) ||
      ""
  ).trim();

  const treasuryLabel = String(
    tx?.treasuryLabel || FEES_TREASURY_LABEL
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

function buildIdempotencyKey(transactionId, idempotencyKey) {
  const provided = String(idempotencyKey || "").trim();
  if (provided) return provided;

  return `cancel-refund:${String(transactionId)}`;
}

function buildRequestedBy(requestedBy = {}) {
  return {
    id: requestedBy?.id ? String(requestedBy.id) : null,
    email: requestedBy?.email ? String(requestedBy.email) : null,
    role: requestedBy?.role ? String(requestedBy.role) : null,
    source: requestedBy?.source || requestedBy?.role || "support",
  };
}

function ensureSupportedFlowForAdmin(tx) {
  if (isInternalTransfer(tx)) return true;
  if (isOutboundExternalPayout(tx)) return true;

  throw createError(400, `Flow non supporté pour annulation/remboursement: ${tx.flow}`);
}

function getSourceCurrency(tx) {
  const currency = normalizeCurrency(
    tx?.senderCurrencySymbol ||
      tx?.senderCurrency ||
      tx?.sourceCurrency ||
      tx?.currency
  );

  if (!currency) {
    throw createError(500, "Devise source introuvable sur la transaction");
  }

  return currency;
}

async function resolveCancellationFeeAmounts({
  tx,
  sourceCurrency,
  grossSource,
}) {
  const senderCountryCode = extractSenderCountryCode(tx);

  /**
   * ══════════════════════════════════════════════════════════════════════════
   * LE BARÈME GOUVERNÉ D'ABORD, LA TABLE STATIQUE EN DERNIER RECOURS
   * ══════════════════════════════════════════════════════════════════════════
   *
   * Jusqu'au 2026-09-16, ces frais venaient d'une table CODÉE EN DUR couvrant
   * deux pays, pendant que l'écran de simulation les lisait dans une autre
   * source (la collection `Fee`) avec son propre repli en dur. L'utilisateur
   * pouvait voir un montant et s'en voir prélever un autre, et modifier le
   * barème affiché n'avait aucun effet sur le prélèvement.
   *
   * ⚠️ POURQUOI UN REPLI SUBSISTE ICI, CONTRAIREMENT AUX CAGNOTTES.
   *
   * La règle du chemin de l'argent est de refuser en fermeture, et c'est ce que
   * font les cagnottes : sans barème, 503. Ici l'arbitrage est inverse, et
   * délibéré — refuser une ANNULATION revient à retenir les fonds d'un
   * utilisateur qui demande à les libérer. C'est la raison pour laquelle
   * `/cancel` est déjà la seule route financière dispensée des contrôles
   * d'éligibilité et d'AML.
   *
   * Le repli est donc conservé, mais il est BRUYANT : chaque recours dit ce
   * qu'il est et ce qu'il faut faire pour qu'il cesse.
   */
  let rule = null;

  try {
    const {
      resolveCancellationFeeFromRules,
    } = require("./pricing/cancellationPricing");

    const depuisBareme = await resolveCancellationFeeFromRules({
      amount: grossSource,
      currency: sourceCurrency,
      country: senderCountryCode,
      method: tx?.method || null,
      provider: tx?.provider || null,
    });

    if (depuisBareme) rule = depuisBareme;
  } catch (err) {
    /**
     * Une panne de lecture des barèmes ne doit pas empêcher une annulation :
     * on le signale et on retombe sur la table. Se taire ici ferait passer une
     * panne pour une absence de règle (règle B.1).
     */
    console.warn(
      `⚠️ [CANCEL] barème d'annulation illisible (${err?.message || err}) — ` +
        "repli sur la table statique."
    );
  }

  if (!rule) {
    rule = resolveCancellationFeeRule({
      countryCode: senderCountryCode,
      currency: sourceCurrency,
    });

    // Ni barème ni table pour cette devise : on refuse, on n'invente pas 0 (B.2).
    if (!rule) {
      throw createError(503, "Frais d’annulation introuvables pour cette devise.", {
        code: "CANCELLATION_FEE_UNAVAILABLE",
      });
    }

    console.warn(
      `⚠️ [CANCEL] aucun barème CANCELLATION ne couvre ${senderCountryCode || "?"}/` +
        `${sourceCurrency} — repli sur la table statique (${rule.source}). ` +
        "CONSÉQUENCE : ces frais ne sont pas gouvernés et ne se modifient pas " +
        "sans déploiement. Déposer les règles : npm run seed:cancellation-pricing"
    );
  }

  let cancellationFee = roundMoney(rule.amount, rule.currency);
  let feeSourceCurrency = normalizeCurrency(rule.currency || sourceCurrency);
  let feeConversionRateToSource = 1;

  if (
    cancellationFee > 0 &&
    feeSourceCurrency &&
    feeSourceCurrency !== sourceCurrency
  ) {
    /** Montant AVANT conversion : il sert à déduire le taux réellement appliqué. */
    const fraisAvantConversion = cancellationFee;

    const converted = await convertAmount(
      feeSourceCurrency,
      sourceCurrency,
      cancellationFee
    );

    const convertedAmount = Number(converted?.converted || 0);
    const convertedRate = Number(converted?.rate || 0);

    if (!Number.isFinite(convertedAmount) || convertedAmount <= 0) {
      throw createError(
        500,
        "Impossible de convertir les frais d’annulation dans la devise du client"
      );
    }

    cancellationFee = roundMoney(convertedAmount, sourceCurrency);

    /**
     * ⚠️ `convertedRate || 1` ÉCRIVAIT UN TAUX FAUX DANS UN CHAMP D'AUDIT.
     *
     * On vient de convertir entre deux devises DIFFÉRENTES : inscrire « 1 pour
     * 1 » parce que le fournisseur n'a pas rendu de taux lisible contredit la
     * ligne du dessus, et le fait avec un chiffre parfaitement plausible.
     *
     * Le taux n'est pas à deviner : la conversion a réussi, on a le montant
     * avant et après. Voir `utils/money.js:tauxEffectif`.
     */
    feeConversionRateToSource =
      tauxEffectif(convertedAmount, fraisAvantConversion, convertedRate) ??
      feeConversionRateToSource;

    feeSourceCurrency = sourceCurrency;
  } else {
    cancellationFee = roundMoney(cancellationFee, sourceCurrency);
  }

  if (cancellationFee > grossSource) {
    throw createError(400, "Frais d’annulation supérieurs au montant réservé");
  }

  return {
    senderCountryCode,
    cancellationFee,
    cancellationFeeType: rule.type || "fixed",
    cancellationFeePercent: Number(rule.percent || 0) || 0,
    cancellationFeeId: rule.feeId || null,
    cancellationFeeSource: rule.source || "static_rule",
    cancellationFeeLabel: rule.label || `${cancellationFee} ${sourceCurrency}`,
    cancellationFeeResolvedBy: rule.resolvedBy || "none",
    feeSourceCurrency,
    feeConversionRateToSource,
  };
}

async function resolveTreasuryCreditAmount({
  cancellationFee,
  sourceCurrency,
}) {
  let treasuryFeeAmount = cancellationFee;
  let treasuryFeeCurrency = sourceCurrency;
  let treasuryConversionRate = 1;

  if (cancellationFee <= 0) {
    return {
      treasuryFeeAmount,
      treasuryFeeCurrency,
      treasuryConversionRate,
    };
  }

  if (
    FEES_TREASURY_DEFAULT_CURRENCY &&
    FEES_TREASURY_DEFAULT_CURRENCY !== sourceCurrency
  ) {
    const converted = await convertAmount(
      sourceCurrency,
      FEES_TREASURY_DEFAULT_CURRENCY,
      cancellationFee
    );

    const convertedAmount = Number(converted?.converted || 0);
    const convertedRate = Number(converted?.rate || 0);

    if (Number.isFinite(convertedAmount) && convertedAmount > 0) {
      treasuryFeeAmount = roundMoney(
        convertedAmount,
        FEES_TREASURY_DEFAULT_CURRENCY
      );
      treasuryFeeCurrency = FEES_TREASURY_DEFAULT_CURRENCY;

      /* Même raison qu'au-dessus : le taux se déduit, il ne se suppose pas. */
      treasuryConversionRate =
        tauxEffectif(convertedAmount, cancellationFee, convertedRate) ??
        treasuryConversionRate;
    }
  }

  return {
    treasuryFeeAmount,
    treasuryFeeCurrency,
    treasuryConversionRate,
  };
}

async function loadTransactionForCancellation(transactionId, session) {
  const sessOpts = maybeSessionOpts(session);

  return Transaction.findById(transactionId)
    .select([
      "+reference",
      "+flow",
      "+provider",
      "+providerStatus",
      "+providerReference",
      "+amount",
      "+netAmount",
      "+senderCurrencySymbol",
      "+senderCurrency",
      "+sourceCurrency",
      "+currency",
      "+sender",
      "+receiver",
      "+status",
      "+funds",
      "+recipientEmail",
      "+fundsReserved",
      "+fundsCaptured",
      "+reserveReleased",
      "+reserveReleasedAt",
      "+beneficiaryCredited",
      "+localAmount",
      "+localCurrencySymbol",
      "+pricingSnapshot",
      "+promotion",
      "+mode",
      "+userId",
      "+metadata",
      "+cancellationFee",
      "+cancellationFeeType",
      "+cancellationFeePercent",
      "+cancellationFeeId",
      "+treasuryUserId",
      "+treasurySystemType",
      "+treasuryLabel",
      "+senderCountryCode",
      "+senderCountry",
      "+sourceCountryCode",
      "+sourceCountry",
      "+fromCountryCode",
      "+fromCountry",
      "+senderSnapshot",
      "+meta",
    ])
    .session(sessOpts.session || null);
}

async function findExistingRefundRequest(transactionId, session) {
  const RefundRequest = getRefundRequestModel();
  const sessOpts = maybeSessionOpts(session);

  return RefundRequest.findOne({
    transactionId: String(transactionId),
    type: "cancellation_refund",
  }).session(sessOpts.session || null);
}

async function createRefundRequestProcessing({
  tx,
  sourceCurrency,
  senderCountryCode,
  grossSource,
  refundAmount,
  cancellationFee,
  feeSourceCurrency,
  treasuryMeta,
  treasuryFeeAmount,
  treasuryFeeCurrency,
  reason,
  requestedBy,
  idempotencyKey,
  metadata,
  session,
}) {
  const RefundRequest = getRefundRequestModel();
  const sessOpts = maybeSessionOpts(session);

  const doc = {
    transactionId: String(tx._id),
    reference: tx.reference || null,
    sender: tx.sender,
    type: "cancellation_refund",
    status: "processing",
    currency: sourceCurrency,
    countryCode: senderCountryCode || null,
    originalAmount: grossSource,
    refundAmount,
    cancellationFee,
    feeSourceCurrency,
    treasuryFeeAmount,
    treasuryFeeCurrency,
    treasurySystemType:
      treasuryMeta?.treasurySystemType || FEES_TREASURY_SYSTEM_TYPE,
    treasuryUserId: treasuryMeta?.treasuryUserId || null,
    treasuryLabel: treasuryMeta?.treasuryLabel || FEES_TREASURY_LABEL,
    reason: sanitize(reason),
    requestedBy,
    idempotencyKey,
    metadata,
  };

  /**
   * UNE DEMANDE RESTÉE EN PLAN SE REPREND (2026-12-24). `failed` et
   * `manual_review_required` bloquaient toute nouvelle demande pour toujours :
   * l'index n'en admet qu'une par transaction, et rien ne les faisait avancer.
   */
  const reopened = await RefundRequest.findOneAndUpdate(
    {
      transactionId: doc.transactionId,
      type: "cancellation_refund",
      status: { $in: ["failed", "manual_review_required"] },
    },
    { $set: { ...doc, failedAt: null, failureReason: null } },
    { returnDocument: "after", ...sessOpts }
  );
  if (reopened) return reopened;

  try {
    const created = await RefundRequest.create([doc], sessOpts);
    return created[0];
  } catch (error) {
    if (error?.code === 11000) {
      const existing = await findExistingRefundRequest(tx._id, session);

      if (existing?.status === "completed") {
        return existing;
      }

      throw createError(
        409,
        "Une demande d’annulation/remboursement existe déjà pour cette transaction"
      );
    }

    throw error;
  }
}

async function markRefundRequestCompleted(refundRequest, session) {
  if (!refundRequest?._id) return null;

  const RefundRequest = getRefundRequestModel();
  const sessOpts = maybeSessionOpts(session);

  return RefundRequest.findByIdAndUpdate(
    refundRequest._id,
    {
      $set: {
        status: "completed",
        completedAt: new Date(),
        failureReason: null,
      },
    },
    {
      returnDocument: "after",
      ...sessOpts,
    }
  );
}

async function markRefundRequestFailed(refundRequest, error, session) {
  if (!refundRequest?._id) return null;

  const RefundRequest = getRefundRequestModel();
  const sessOpts = maybeSessionOpts(session);

  return RefundRequest.findByIdAndUpdate(
    refundRequest._id,
    {
      $set: {
        status: "failed",
        failedAt: new Date(),
        failureReason:
          error?.message || "Échec de l’annulation/remboursement",
      },
    },
    {
      returnDocument: "after",
      ...sessOpts,
    }
  );
}

/**
 * Ce qui s'écrit APRÈS le commit : le corps de la transaction est rejouable, et
 * une trace d'audit en double vaut une trace fausse.
 */
function afterCommit({ tx, status, type, amount, currency, requestedBy, reason, ip, details }) {
  return async () => {
    getTxMetrics().observeTransactionDoc(tx, status);
    await restorePromotion(tx.promotion || null);

    await logTransaction({
      userId: requestedBy.id || null,
      type,
      provider: tx.provider || tx.funds || "paynoval",
      amount,
      currency,
      toEmail: "",
      details: {
        transactionId: String(tx._id),
        reference: tx.reference || null,
        reason,
        flow: tx.flow,
        requestedBy,
        ...details,
      },
      flagged: false,
      flagReason: "",
      transactionId: tx._id,
      ip,
    }).catch(auditLogLost({ scope: "cancellation", tx }));
  };
}

/** Virement interne déjà réglé : remboursement ENTIER, frais compris. */
async function refundExecuted({ tx, reason, requestedBy, idempotencyKey, ip, session }) {
  assertTransition(tx.status, "refunded");

  const requester = buildRequestedBy(requestedBy);
  const currency = getSourceCurrency(tx);
  const amount = roundMoney(toFloat(tx.amount), currency);

  const refundRequest = await createRefundRequestProcessing({
    tx,
    sourceCurrency: currency,
    senderCountryCode: extractSenderCountryCode(tx),
    grossSource: amount,
    refundAmount: amount,
    cancellationFee: 0,
    feeSourceCurrency: currency,
    treasuryMeta: null,
    treasuryFeeAmount: 0,
    treasuryFeeCurrency: null,
    reason,
    requestedBy: requester,
    idempotencyKey: buildIdempotencyKey(tx._id, idempotencyKey),
    metadata: { flow: tx.flow, provider: tx.provider || null, kind: "executed_transfer" },
    session,
  });

  const refund = await refundExecutedTransfer({
    tx,
    refundRequestId: refundRequest._id,
    reason,
    session,
    deps: {
      debitReceiverFunds,
      reverseTreasuryRevenue,
      refundSenderFunds,
      publishDomainEvent,
      notifyTransactionEvent,
      isReferralEligibleMode,
    },
  });

  await markRefundRequestCompleted(refundRequest, session);

  return {
    afterCommit: afterCommit({
      tx,
      status: "refunded",
      type: "admin_refund",
      amount,
      currency,
      requestedBy: requester,
      reason,
      ip,
      details: { revenueReversed: refund.revenueReversed },
    }),
    refunded: true,
    alreadyProcessed: false,
    manualReviewRequired: false,
    transactionId: String(tx._id),
    reference: tx.reference || null,
    flow: tx.flow,
    status: tx.status,
    providerStatus: tx.providerStatus,
    refundAmount: amount,
    cancellationFee: 0,
    currency,
    refundRequestId: String(refundRequest._id),
    refundRequestStatus: "completed",
  };
}

async function processAdminCancelRefund({
  transactionId,
  reason,
  requestedBy,
  idempotencyKey,
  ip,
  session,
  finalStatus = ADMIN_CANCEL_REFUND_STATUS,
}) {
  if (!transactionId) {
    throw createError(400, "transactionId requis pour annuler/rembourser");
  }

  const cleanReason = sanitize(reason || "");

  if (!cleanReason || cleanReason.length < 5) {
    throw createError(400, "Le motif d’annulation est obligatoire");
  }

  const tx = await loadTransactionForCancellation(transactionId, session);

  if (!tx) {
    throw createError(404, "Transaction introuvable");
  }

  ensureSupportedFlowForAdmin(tx);

  const existingRefundRequest = await findExistingRefundRequest(tx._id, session);

  if (existingRefundRequest?.status === "completed") {
    return {
      alreadyProcessed: true,
      manualReviewRequired: false,
      transactionId: String(tx._id),
      reference: tx.reference || null,
      flow: tx.flow,
      status: tx.status,
      refundRequestStatus: existingRefundRequest.status,
      refundAmount: existingRefundRequest.refundAmount,
      cancellationFee: existingRefundRequest.cancellationFee,
      currency: existingRefundRequest.currency,
      treasuryFeeAmount: existingRefundRequest.treasuryFeeAmount,
      treasuryFeeCurrency: existingRefundRequest.treasuryFeeCurrency,
      treasurySystemType: existingRefundRequest.treasurySystemType,
      treasuryUserId: existingRefundRequest.treasuryUserId,
      message: "Cette transaction a déjà été annulée/remboursée.",
    };
  }

  if (existingRefundRequest?.status === "processing") {
    throw createError(
      409,
      "Une demande d’annulation/remboursement est déjà en cours pour cette transaction"
    );
  }

  if (["cancelled", "cancelled_refunded", "refunded"].includes(String(tx.status))) {
    throw createError(409, "Cette transaction est déjà annulée ou remboursée");
  }

  if (isRefundableTransfer(tx)) {
    return refundExecuted({ tx, reason: cleanReason, requestedBy, idempotencyKey, ip, session });
  }

  if (tx.fundsCaptured || tx.beneficiaryCredited) {
    /**
     * L'argent est chez l'opérateur ou la banque : PayNoval ne peut pas le
     * reprendre. On le dit, au lieu d'ouvrir un dossier sans suite possible.
     */
    throw createError(
      409,
      "Versement déjà exécuté par le prestataire : il ne peut plus être repris. Le destinataire doit renvoyer l'argent.",
      { code: "PAYOUT_ALREADY_DELIVERED" }
    );
  }

  assertTransition(tx.status, "cancelled");

  const sourceCurrency = getSourceCurrency(tx);
  const senderCountryCode = extractSenderCountryCode(tx);
  const grossSource = roundMoney(toFloat(tx.amount), sourceCurrency);
  const netStored = roundMoney(toFloat(tx.netAmount), sourceCurrency);

  if (!grossSource || grossSource <= 0) {
    throw createError(400, "Montant de transaction invalide");
  }

  const requestedByPayload = buildRequestedBy(requestedBy);

  const safeIdempotencyKey = buildIdempotencyKey(
    tx._id,
    idempotencyKey
  );

  const feeInfo = await resolveCancellationFeeAmounts({
    tx,
    sourceCurrency,
    grossSource,
  });

  const cancellationFee = feeInfo.cancellationFee;

  if (cancellationFee > netStored && netStored > 0) {
    throw createError(400, "Frais d’annulation supérieurs au net à rembourser");
  }

  const refundAmount = roundMoney(grossSource - cancellationFee, sourceCurrency);

  const treasuryMeta =
    cancellationFee > 0 ? resolveFeesTreasuryMeta(tx) : null;

  const {
    treasuryFeeAmount,
    treasuryFeeCurrency,
    treasuryConversionRate,
  } = await resolveTreasuryCreditAmount({
    cancellationFee,
    sourceCurrency,
  });

  const wasUnderReview = tx.status === "pending_review";

  const refundRequest = await createRefundRequestProcessing({
    tx,
    sourceCurrency,
    senderCountryCode,
    grossSource,
    refundAmount,
    cancellationFee,
    feeSourceCurrency: feeInfo.feeSourceCurrency,
    treasuryMeta,
    treasuryFeeAmount,
    treasuryFeeCurrency,
    reason: cleanReason,
    requestedBy: requestedByPayload,
    idempotencyKey: safeIdempotencyKey,
    metadata: {
      flow: tx.flow,
      provider: tx.provider || null,
      providerStatus: tx.providerStatus || null,
      cancellationFeeSource: feeInfo.cancellationFeeSource,
      cancellationFeeResolvedBy: feeInfo.cancellationFeeResolvedBy,
      cancellationFeeLabel: feeInfo.cancellationFeeLabel,
      feeConversionRateToSource: feeInfo.feeConversionRateToSource,
      treasuryConversionRate,
    },
    session,
  });

  try {
    await releaseHeldReserve({ tx, session });

    let feeChargeResult = null;

    /**
     * ⚠️ `!tx.cancellationFeeCharged` EST INDISPENSABLE.
     *
     * La condition ne portait que sur le montant. Or `cancelled → relaunch →
     * cancelled` est un cycle autorisé par la machine à états, et ce chemin
     * support partage la portée avec `/cancel` côté utilisateur : une seconde
     * annulation reprélevait les frais. En mode dégradé, le débit du
     * portefeuille est déjà validé et non annulable au moment où le grand livre
     * refuse l'écriture — frais prélevés deux fois, grand livre n'en
     * enregistrant qu'un.
     *
     * Même motif que `if (tx.fundsReserved && !tx.reserveReleased)` au-dessus.
     */
    if (
      cancellationFee > 0 &&
      treasuryMeta?.treasuryUserId &&
      !tx.cancellationFeeCharged
    ) {
      feeChargeResult = await chargeCancellationFee({
        transaction: tx,
        senderId: tx.sender,
        senderCurrency: sourceCurrency,
        feeSourceAmount: cancellationFee,
        treasuryUserId: treasuryMeta.treasuryUserId,
        treasurySystemType: treasuryMeta.treasurySystemType,
        treasuryLabel: treasuryMeta.treasuryLabel,
        treasuryFeeAmount,
        treasuryFeeCurrency,
        conversionRateToTreasury: treasuryConversionRate,
        feeType: feeInfo.cancellationFeeType,
        feePercent: feeInfo.cancellationFeePercent,
        feeId: feeInfo.cancellationFeeId,
        session,
      });

      tx.cancellationFeeCharged = true;
      tx.cancellationFeeChargedAt = new Date();
    }

    tx.status = finalStatus || "cancelled";
    tx.cancelledAt = new Date();
    tx.cancelReason = `Annulé par le support : ${cleanReason}`;
    tx.providerStatus = "CANCELLED_REFUNDED_BY_SUPPORT";

    tx.cancellationFee = cancellationFee;
    tx.cancellationFeeType = feeInfo.cancellationFeeType;
    tx.cancellationFeePercent = feeInfo.cancellationFeePercent;
    tx.cancellationFeeId = feeInfo.cancellationFeeId;

    if (treasuryMeta) {
      tx.treasuryUserId = treasuryMeta.treasuryUserId;
      tx.treasurySystemType = treasuryMeta.treasurySystemType;
      tx.treasuryLabel = treasuryMeta.treasuryLabel;
    } else {
      tx.treasuryUserId = tx.treasuryUserId || null;
      tx.treasurySystemType =
        tx.treasurySystemType || FEES_TREASURY_SYSTEM_TYPE;
      tx.treasuryLabel = tx.treasuryLabel || FEES_TREASURY_LABEL;
    }

    const prevMeta =
      tx.meta && typeof tx.meta === "object" && !Array.isArray(tx.meta)
        ? tx.meta
        : {};

    tx.meta = {
      ...prevMeta,
      cancellationFeeSource: feeInfo.cancellationFeeSource,
      cancellationFeeResolvedBy: feeInfo.cancellationFeeResolvedBy,
      cancellationFeeLabel: feeInfo.cancellationFeeLabel,
      cancellationFeeResolvedAt: new Date().toISOString(),
      feeConversionRateToSource: feeInfo.feeConversionRateToSource,
      treasuryFeeAmount,
      treasuryFeeCurrency,
      treasuryConversionRate,
      feesTreasuryDefaultCurrency: FEES_TREASURY_DEFAULT_CURRENCY,
      adminCancelRefund: {
        refundRequestId: String(refundRequest._id),
        status: "completed",
        refundAmount,
        cancellationFee,
        requestedBy: requestedByPayload,
        completedAt: new Date().toISOString(),
      },
    };

    const sessOpts = maybeSessionOpts(session);
    await tx.save(sessOpts);

    const completedRefundRequest = await markRefundRequestCompleted(
      refundRequest,
      session
    );

    // Un destinataire jamais prévenu (virement en revue) n'apprend pas l'annulation.
    await notifyTransactionEvent(tx, "cancelled", session, sourceCurrency, { senderOnly: wasUnderReview });

    await publishDomainEvent(
      {
        name: "transaction.cancelled.v1",
        aggregateId: String(tx._id),
        occurredAt: tx.cancelledAt,
        payload: {
          transactionId: String(tx._id),
          reference: tx.reference || "",
          senderId: String(tx.sender || ""),
          amount: grossSource,
          currency: sourceCurrency,
          reason: "CANCELLED_BY_SUPPORT",
          cancelledAt: tx.cancelledAt.toISOString(),
          mode: String(tx.mode || ""),
        },
      },
      session
    );

    return {
      afterCommit: afterCommit({
        tx,
        status: "cancelled",
        type: "admin_cancel_refund",
        amount: grossSource,
        currency: sourceCurrency,
        requestedBy: requestedByPayload,
        reason: cleanReason,
        ip,
        details: { refundAmount, cancellationFee },
      }),
      alreadyProcessed: false,
      manualReviewRequired: false,
      transactionId: String(tx._id),
      reference: tx.reference || null,
      flow: tx.flow,
      status: tx.status,
      providerStatus: tx.providerStatus,
      reserveReleased: !!tx.reserveReleased,
      releasedAmount: grossSource,
      refundAmount,
      refundedToSenderAfterFee: refundAmount,
      currency: sourceCurrency,
      cancellationFeeInSenderCurrency: cancellationFee,
      cancellationFeeType: feeInfo.cancellationFeeType,
      cancellationFeePercent: feeInfo.cancellationFeePercent,
      cancellationFeeId: feeInfo.cancellationFeeId,
      cancellationFeeSource: feeInfo.cancellationFeeSource,
      cancellationFeeResolvedBy: feeInfo.cancellationFeeResolvedBy,
      cancellationFeeLabel: feeInfo.cancellationFeeLabel,
      treasuryFeeCredited: treasuryFeeAmount,
      treasuryFeeCurrency,
      treasuryConversionRate,
      treasuryUserId: treasuryMeta?.treasuryUserId || tx.treasuryUserId || null,
      treasurySystemType:
        treasuryMeta?.treasurySystemType ||
        tx.treasurySystemType ||
        FEES_TREASURY_SYSTEM_TYPE,
      treasuryLabel:
        treasuryMeta?.treasuryLabel || tx.treasuryLabel || FEES_TREASURY_LABEL,
      refundRequestId: completedRefundRequest?._id
        ? String(completedRefundRequest._id)
        : String(refundRequest._id),
      refundRequestStatus: completedRefundRequest?.status || "completed",
      feeChargeResult: feeChargeResult || null,
    };
  } catch (error) {
    await markRefundRequestFailed(refundRequest, error, session);
    throw error;
  }
}

module.exports = {
  INTERNAL_FLOW,
  OUTBOUND_EXTERNAL_FLOWS,
  FEES_TREASURY_SYSTEM_TYPE,
  FEES_TREASURY_LABEL,
  FEES_TREASURY_DEFAULT_CURRENCY,
  isInternalTransfer,
  isOutboundExternalPayout,
  resolveFeesTreasuryMeta,
  resolveCancellationFeeAmounts,
  resolveTreasuryCreditAmount,
  processAdminCancelRefund,
};