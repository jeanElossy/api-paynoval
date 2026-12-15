"use strict";

/**
 * ============================================================================
 * CODE DE VALIDATION DU PAYEUR — DÉPÔT MOBILE MONEY (2026-12-14)
 * ============================================================================
 *
 * Certains opérateurs (Orange Money en Côte d'Ivoire, notamment) n'encaissent
 * qu'après un code saisi par le payeur : la consigne `mobile_money_otp` est
 * rendue à l'initiation du dépôt, et le payeur renvoie ici le code reçu.
 *
 * Deux portes, un seul cœur :
 *   - un client PayNoval pour SON dépôt (`/transactions/payer-code`), identité
 *     PROUVÉE par le JWT, propriétaire seul ;
 *   - un payeur INVITÉ d'une cagnotte (`/collections/:reference/payer-code`),
 *     relayé par la passerelle.
 *
 * Ce que ce code NE fait PAS : aucun argent ne bouge, rien n'est écrit au grand
 * livre. Le code transmis, le prestataire prélève ; seul le rappel signé et
 * relu (moteur de règlement) crédite. La réponse dit donc « en cours », jamais
 * « réussi » (règle B.3).
 *
 * Le code n'est JAMAIS journalisé, stocké ni renvoyé (règle B.4) : il porte le
 * nom `otp` dans les corps de requête, que le masquage des journaux reconnaît.
 * Les refus parlent de l'OPÉRATEUR, jamais du prestataire technique.
 */

const createError = require("http-errors");
const { sanitizeMobileMoneyNextAction } = require("../providers/nextAction");

let logger = console;
try {
  logger = require("../../../logger");
} catch {}

const COLLECTION_FLOW = "MOBILEMONEY_COLLECTION_TO_PAYNOVAL";
const OTP_FORMAT = /^\d{4,8}$/;

function payerCodeError(status, code, message) {
  return createError(status, message, { code });
}

const ERRORS = Object.freeze({
  notFound: () => payerCodeError(404, "TRANSACTION_NOT_FOUND", "Opération introuvable."),
  notExpected: () =>
    payerCodeError(409, "PAYER_CODE_NOT_EXPECTED", "Aucun code n'est attendu pour cette opération."),
  invalid: () =>
    payerCodeError(
      422,
      "PAYER_CODE_INVALID",
      "Code incorrect. Vérifiez le code reçu de votre opérateur et réessayez."
    ),
  refused: () => payerCodeError(422, "PAYER_CODE_REFUSED", "Code refusé par l'opérateur."),
  unavailable: () =>
    payerCodeError(
      503,
      "PAYER_CODE_UNAVAILABLE",
      "Validation momentanément impossible. Réessayez dans un instant."
    ),
});

function requireOtpFormat(otp) {
  const value = String(otp ?? "").trim();
  if (!OTP_FORMAT.test(value)) throw ERRORS.invalid();
  return value;
}

/** Refus du prestataire → erreur publique neutre. */
function refusalFor(result) {
  if (!result || result.outcome !== "refused") return ERRORS.unavailable();
  if (result.code === "otp_invalid") return ERRORS.invalid();
  if (result.code === "otp_not_expected") return ERRORS.notExpected();
  return ERRORS.refused();
}

/**
 * Cœur commun : transmet le code pour un ordre d'encaissement déjà accepté.
 * `order` : `{ provider, providerReference, mode }`.
 */
async function authorizeOrder({ order, otp, getAdapter, context }) {
  const code = requireOtpFormat(otp);
  const adapter = getAdapter({ rail: "mobilemoney", provider: order.provider, mode: order.mode });

  if (typeof adapter?.authorizeCollection !== "function") throw ERRORS.notExpected();

  let result;
  try {
    result = await adapter.authorizeCollection({ providerReference: order.providerReference, otp: code });
  } catch (err) {
    if (err?.code === "OTP_INVALID") throw ERRORS.invalid();
    throw err;
  }

  if (result?.outcome === "ok") {
    logger.info?.("[payer-code] code transmis à l'opérateur", { ...context, outcome: "ok" });
    return {
      success: true,
      status: "processing",
      nextAction: sanitizeMobileMoneyNextAction(result.nextAction),
      message: "Code transmis. La confirmation de votre opérateur arrive dans un instant.",
    };
  }

  const error = refusalFor(result);
  logger.warn?.("[payer-code] code non accepté", { ...context, outcome: error.code });
  throw error;
}

async function resendOrder({ order, getAdapter, context }) {
  const adapter = getAdapter({ rail: "mobilemoney", provider: order.provider, mode: order.mode });
  if (typeof adapter?.resendCollectionOtp !== "function") throw ERRORS.notExpected();

  const result = await adapter.resendCollectionOtp({ providerReference: order.providerReference });

  if (result?.outcome === "ok") {
    logger.info?.("[payer-code] nouveau code demandé", { ...context, outcome: "ok" });
    return { success: true, message: "Un nouveau code vous a été envoyé par votre opérateur." };
  }

  const error = result?.outcome === "refused" && result.code === "otp_not_expected" ? ERRORS.notExpected() : refusalFor(result);
  logger.warn?.("[payer-code] renvoi du code non accepté", { ...context, outcome: error.code });
  throw error;
}

/* ── Client PayNoval : son propre dépôt ───────────────────────────────────── */

function defaultDeps() {
  return {
    async findTransaction(transactionId) {
      const runtime = require("../shared/runtime");
      const { Transaction } = runtime.lazyModels(["Transaction"]);
      return Transaction.findById(transactionId).lean();
    },
    getAdapter(args) {
      return require("../../../providers/providerSelector").getProviderAdapter(args);
    },
  };
}

/**
 * Le dépôt doit appartenir au demandeur, être un encaissement mobile money en
 * cours, et avoir été accepté par le prestataire. Une opération d'autrui répond
 * « introuvable » : on ne confirme pas son existence.
 */
async function loadOwnCollection({ userId, transactionId }, deps) {
  const tx = transactionId ? await deps.findTransaction(transactionId) : null;

  if (!tx || !userId || String(tx.userId || "") !== String(userId)) throw ERRORS.notFound();

  if (tx.flow !== COLLECTION_FLOW || tx.status !== "processing" || !tx.providerReference) {
    throw ERRORS.notExpected();
  }

  return tx;
}

async function submitPayerCode({ userId, transactionId, otp }, deps = defaultDeps()) {
  const tx = await loadOwnCollection({ userId, transactionId }, deps);
  const out = await authorizeOrder({
    order: { provider: tx.provider, providerReference: tx.providerReference, mode: tx.mode },
    otp,
    getAdapter: deps.getAdapter,
    context: { userId: String(userId), transactionId: String(tx._id) },
  });
  return { ...out, transactionId: String(tx._id) };
}

async function resendPayerCode({ userId, transactionId }, deps = defaultDeps()) {
  const tx = await loadOwnCollection({ userId, transactionId }, deps);
  const out = await resendOrder({
    order: { provider: tx.provider, providerReference: tx.providerReference, mode: tx.mode },
    getAdapter: deps.getAdapter,
    context: { userId: String(userId), transactionId: String(tx._id) },
  });
  return { ...out, transactionId: String(tx._id) };
}

function userIdOf(req) {
  return req.user?._id || req.user?.id || null;
}

async function submitPayerCodeController(req, res) {
  const out = await submitPayerCode({
    userId: userIdOf(req),
    transactionId: req.body?.transactionId,
    otp: req.body?.otp,
  });
  return res.status(200).json(out);
}

async function resendPayerCodeController(req, res) {
  const out = await resendPayerCode({ userId: userIdOf(req), transactionId: req.body?.transactionId });
  return res.status(200).json(out);
}

/* ── Payeur invité d'une cagnotte ─────────────────────────────────────────── */

/**
 * L'encaissement invité est retrouvé par SA référence (rendue au payeur à
 * l'initiation). Il doit être en attente chez le prestataire, par mobile money.
 * Toujours en production : aucune cagnotte de simulation n'accepte d'invité.
 */
async function loadGuestCollection(reference, deps) {
  const ref = String(reference ?? "").trim();
  const intent = ref ? await deps.findCollectionIntent(ref) : null;

  if (!intent) throw ERRORS.notFound();
  if (intent.rail !== "mobilemoney" || intent.status !== "pending" || !intent.providerReference) {
    throw ERRORS.notExpected();
  }

  return intent;
}

function defaultGuestDeps() {
  return {
    async findCollectionIntent(reference) {
      const { getTxConn } = require("../../../config/db");
      const Model = getTxConn().models.CollectionIntent;
      return Model ? Model.findOne({ reference }).lean() : null;
    },
    getAdapter(args) {
      return require("../../../providers/providerSelector").getProviderAdapter(args);
    },
  };
}

async function submitGuestPayerCode({ reference, otp }, deps = defaultGuestDeps()) {
  const intent = await loadGuestCollection(reference, deps);
  const out = await authorizeOrder({
    order: { provider: intent.provider, providerReference: intent.providerReference, mode: "live" },
    otp,
    getAdapter: deps.getAdapter,
    context: { collection: intent.reference },
  });
  return { ...out, collection: intent.reference };
}

async function resendGuestPayerCode({ reference }, deps = defaultGuestDeps()) {
  const intent = await loadGuestCollection(reference, deps);
  const out = await resendOrder({
    order: { provider: intent.provider, providerReference: intent.providerReference, mode: "live" },
    getAdapter: deps.getAdapter,
    context: { collection: intent.reference },
  });
  return { ...out, collection: intent.reference };
}

module.exports = {
  COLLECTION_FLOW,
  submitPayerCode,
  resendPayerCode,
  submitPayerCodeController,
  resendPayerCodeController,
  submitGuestPayerCode,
  resendGuestPayerCode,
};
