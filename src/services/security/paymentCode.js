"use strict";

/**
 * ============================================================================
 * CODE PAYNOVAL AU PAIEMENT — LE SERVEUR DÉCIDE (2026-12-24)
 * ============================================================================
 *
 * La signature de l'appareil accepte aussi le code du TÉLÉPHONE, souvent connu
 * d'un proche. L'app demandait déjà le code PayNoval en plus, mais elle était
 * seule à le décider : une app modifiée s'en passait. Comme chez Revolut, ce
 * code est exigé ICI, où l'argent est réservé :
 *   1. pour un BÉNÉFICIAIRE NOUVEAU ;
 *   2. quand le CUMUL sorti depuis le dernier code dépasse un seuil.
 *
 * La preuve est `Device.paymentCodeAt`, écrite par `paynoval-backend` après un
 * code vérifié POUR UN PAIEMENT (`services/devices/appPinService.js`) : ouvrir
 * l'app ne compte pas. Un code couvre UN paiement, dans les 5 minutes ; ce
 * paiement-là n'entre pas dans le cumul suivant.
 *
 * Appelé DANS la transaction Mongo, après la réservation, comme les plafonds
 * (`limits/limitService.js#assertWithinLimits`) : deux envois simultanés ne se
 * partagent pas un code. Une lecture impossible remonte : rien ne part (B.2).
 *
 * Éteint tant que `PAYMENT_CODE_ENFORCED` ne vaut pas exactement `true` : une
 * app plus ancienne ne sait pas envoyer cette preuve, tous ses paiements
 * seraient refusés. Annoncé au démarrage avec sa conséquence.
 */

const createError = require("http-errors");

const { isCounted, operationsOfTransaction, sourceAmountOf, sourceCurrencyOf, loadUsageRows } = require("../limits/limitUsage");

/** DOIT rester identique à `payNoval-master/utils/stepUpPolicy.js` (`DEFAULT_AMOUNT_THRESHOLDS`). */
const CODE_THRESHOLDS = Object.freeze({ XOF: 50000, XAF: 50000, EUR: 75, USD: 75, CAD: 100 });
/** Devise non listée : prudent plutôt que permissif. */
const FALLBACK_THRESHOLD = 50;

const CODE_TTL_MS = 5 * 60 * 1000;
/** Écart d'horloge toléré entre les deux services. */
const CLOCK_SKEW_MS = 30 * 1000;

const PAYMENT_CODE_REQUIRED = "PAYMENT_CODE_REQUIRED";
const REASON = Object.freeze({ NEW_PAYEE: "newPayee", AMOUNT: "amount" });

/** Participations sans personne devant l'écran : mandat déjà confirmé par le code, compte de démonstration préparé. */
const PAYMENT_CODE_EXEMPTIONS = Object.freeze(["recurring_mandate", "demo_seed"]);

const isPaymentCodeEnforced = (env = process.env) => {
  const raw = env.PAYMENT_CODE_ENFORCED;
  if (raw != null && String(raw).trim() !== "") return String(raw).toLowerCase() === "true";
  // Non configurée (2026-12-29) : EXIGÉ sur un serveur déployé (`NODE_ENV=production`),
  // souple en développement et en test. Fail-closed. Déjà posée à `true` sur Render :
  // ce défaut ne change rien aujourd'hui, il protège un futur déploiement.
  return String(env.NODE_ENV || "").toLowerCase() === "production";
};

const timeOf = (value) => {
  const at = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(at) ? at : null;
};

/** Code saisi il y a moins de cinq minutes. Date absente ou illisible : non. */
function isFreshCode({ codeAt, now = Date.now() }) {
  const at = timeOf(codeAt);
  return at !== null && now - at <= CODE_TTL_MS && now - at >= -CLOCK_SKEW_MS;
}

/** Sorties d'argent engagées depuis le code, de la plus ancienne à la plus récente. */
function outgoingSinceCode(rows, codeAt) {
  return (rows || [])
    .filter((tx) => isCounted(tx.status) && !operationsOfTransaction(tx).includes("DEPOSIT"))
    .map((tx) => ({ tx, at: timeOf(tx.createdAt) }))
    // Une date illisible compte : bloquer un peu tôt vaut mieux que laisser passer.
    .filter(({ at }) => codeAt === null || at === null || at >= codeAt)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .map(({ tx }) => tx);
}

/**
 * Décision PURE.
 * @returns {null | "newPayee" | "amount"} raison d'exiger le code
 */
function paymentCodeReason({ codeAt = null, knownPayee, rows, amount, currency, now = Date.now() }) {
  const at = timeOf(codeAt);
  const since = outgoingSinceCode(rows, at);

  // Un code tout frais, qui n'a encore couvert aucun paiement.
  if (isFreshCode({ codeAt, now }) && since.length === 0) return null;

  if (knownPayee !== true) return REASON.NEW_PAYEE;

  const iso = String(currency || "").trim().toUpperCase();
  const value = Number(amount);
  if (!/^[A-Z]{3}$/.test(iso) || !(value > 0)) return REASON.AMOUNT;

  // Le paiement que ce code a confirmé (le premier, dans les 5 minutes) ne compte pas dans le cumul.
  const firstAt = at === null || !since.length ? null : timeOf(since[0].createdAt);
  const covered = firstAt !== null && firstAt - at <= CODE_TTL_MS;
  const spent = (covered ? since.slice(1) : since)
    .filter((tx) => sourceCurrencyOf(tx) === iso)
    .reduce((total, tx) => total + sourceAmountOf(tx), 0);
  const threshold = Object.prototype.hasOwnProperty.call(CODE_THRESHOLDS, iso) ? CODE_THRESHOLDS[iso] : FALLBACK_THRESHOLD;
  return spent + value > threshold ? REASON.AMOUNT : null;
}

const MESSAGES = Object.freeze({
  [REASON.NEW_PAYEE]: "Premier paiement vers ce bénéficiaire : confirmez avec votre code PayNoval.",
  [REASON.AMOUNT]: "Pour ce montant, confirmez avec votre code PayNoval.",
});

/** 428, comme l'attente d'une signature ; jamais 409, que l'app lit comme une issue incertaine. */
const paymentCodeError = (reason) =>
  createError(428, MESSAGES[reason] || MESSAGES[REASON.AMOUNT], { code: PAYMENT_CODE_REQUIRED });

function defaultDeps() {
  const { getTxConn, getUsersConn } = require("../../config/db");
  const conn = getTxConn();
  return {
    Device: require("../../models/Device")(getUsersConn()),
    Transaction: conn.models.Transaction || require("../../models/Transaction")(conn),
    CagnotteSettlement: conn.models.CagnotteSettlement || require("../../models/CagnotteSettlement")(conn),
  };
}

/**
 * Le dernier code saisi pour un paiement sur CET appareil, qui doit être celui du
 * compte. `digest` : le paiement précis que ce code confirme, s'il en nomme un.
 */
async function readPaymentCode({ Device, userId, deviceId }) {
  if (!/^[a-f\d]{24}$/i.test(String(deviceId || ""))) return { at: null, digest: null };
  const device = await Device.findOne({ _id: String(deviceId), user: userId }).select("paymentCodeAt paymentCodeDigest").lean();
  return { at: device?.paymentCodeAt || null, digest: device?.paymentCodeDigest || null };
}

/**
 * Lève `428 PAYMENT_CODE_REQUIRED` si ce paiement doit être confirmé par le code.
 * `transactionId` : l'opération en cours, déjà écrite, à ne pas compter.
 * `digest` : ce paiement-ci (`transactionSignature.js#paymentDigest`). Un code donné
 * pour un AUTRE paiement ne le confirme pas.
 */
async function assertPaymentCode(
  { userId, deviceId, knownPayee, amount, currency, transactionId = null, idempotencyKey = null, digest = null, session = null },
  { env = process.env, deps = null, now = () => Date.now() } = {}
) {
  if (!isPaymentCodeEnforced(env)) return;
  const { Device, Transaction, CagnotteSettlement } = deps || defaultDeps();
  // Sans transaction Mongo partagée, la garde passe AVANT l'écriture : le rejeu d'un
  // paiement DÉJÀ créé ne doit pas recevoir ce refus, l'app en ferait un second. L'index
  // unique (compte + clé) tranche ensuite.
  if (!transactionId && idempotencyKey && (await Transaction.exists({ sender: userId, idempotencyKey: String(idempotencyKey) }))) return;
  const at = now();
  const given = await readPaymentCode({ Device, userId, deviceId });
  const codeAt = given.digest && given.digest !== digest ? null : given.at;
  const loaded = await loadUsageRows({ userId, now: at, Transaction, CagnotteSettlement, session });
  const rows = transactionId ? loaded.filter((row) => String(row._id) !== String(transactionId)) : loaded;
  const reason = paymentCodeReason({ codeAt, knownPayee, rows, amount, currency, now: at });
  if (reason) throw paymentCodeError(reason);
}

/** Ligne de démarrage : l'état ET sa conséquence (règle B.6). */
const paymentCodeStartupLine = (env = process.env) =>
  isPaymentCodeEnforced(env)
    ? "✅ Code PayNoval exigé par le serveur pour un bénéficiaire nouveau ou un cumul élevé."
    : "⚠️ Code PayNoval au paiement NON exigé par le serveur (PAYMENT_CODE_ENFORCED≠true) — CONSÉQUENCE : seule l'app le " +
      "demande, une app modifiée peut s'en passer. À activer dès que l'app mise à jour est installée.";

module.exports = {
  CODE_THRESHOLDS,
  FALLBACK_THRESHOLD,
  CODE_TTL_MS,
  PAYMENT_CODE_REQUIRED,
  PAYMENT_CODE_EXEMPTIONS,
  REASON,
  isPaymentCodeEnforced,
  isFreshCode,
  readPaymentCode,
  paymentCodeReason,
  assertPaymentCode,
  paymentCodeStartupLine,
};
