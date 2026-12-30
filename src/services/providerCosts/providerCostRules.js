"use strict";

/**
 * COÛT DU PRESTATAIRE ET MARGE RÉELLE — LES RÈGLES (2026-12-30).
 *
 * Pur : aucune base, aucun réseau. Deux principes, tenus ici :
 *   · un coût non lu est INCONNU, jamais nul, et son opération ne compte dans
 *     aucune marge (sinon la marge serait surestimée) ;
 *   · une conversion se fait au taux FIGÉ de l'opération, jamais au taux du
 *     jour ; sans taux, le montant reste dans sa devise, à part.
 */

const { FLOW_KINDS } = require("../monerails/monerailsSyncRules");
const { buildTreasuryRevenueBreakdown } = require("../pricingSnapshotNormalizer");
const { expectedProviderLeg } = require("../settlement/settlementIdentity");
const { roundMoney } = require("../../utils/money");

const HOUR_MS = 3600 * 1000;
const MAX_RETRY_MS = 24 * HOUR_MS;

const FLOW_BY_KIND = Object.freeze({ collection: "deposit", payout: "payout" });

const upper = (value) => String(value || "").trim().toUpperCase();

/** `null` si illisible : jamais zéro par défaut. */
function readNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(typeof value === "object" ? value.toString() : value);
  return Number.isFinite(n) ? n : null;
}

const readDate = (value) => {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
};

/** Taux vers `marginCurrency`, tels que l'opération les a figés. */
function ratesOf(marginCurrency, candidates) {
  const rates = new Map([[marginCurrency, 1]]);
  for (const [currency, rate] of candidates) {
    const code = upper(currency);
    const value = Number(rate);
    if (code && !rates.has(code) && Number.isFinite(value) && value > 0) rates.set(code, value);
  }
  return [...rates].map(([currency, rate]) => ({ currency, rate }));
}

function ratesOfTransaction(tx) {
  const revenue = buildTreasuryRevenueBreakdown(tx.pricingSnapshot || {});
  const { feeRevenue, fxRevenue, marketRate } = revenue;
  const marginCurrency = upper(feeRevenue.treasuryCurrency);
  const from = upper(tx.pricingSnapshot?.request?.fromCurrency);
  const to = upper(tx.pricingSnapshot?.request?.toCurrency);
  const market = Number(marketRate);

  const candidates = [];
  if (upper(feeRevenue.treasuryCurrency) === marginCurrency) {
    candidates.push([feeRevenue.sourceCurrency, feeRevenue.conversionRateToTreasury]);
  }
  if (upper(fxRevenue.treasuryCurrency) === marginCurrency) {
    candidates.push([fxRevenue.sourceCurrency, fxRevenue.conversionRateToTreasury]);
  }
  if (market > 0 && from === marginCurrency) candidates.push([to, 1 / market]);
  if (market > 0 && to === marginCurrency) candidates.push([from, market]);

  return { marginCurrency, rates: ratesOf(marginCurrency, candidates) };
}

/** `null` si l'opération est incomplète : elle est comptée à part, pas inventée. */
function complete(operation) {
  const { operationId, reference, operationAt, amount, currency } = operation;
  return operationId && reference && operationAt && amount !== null && amount > 0 && currency ? operation : null;
}

function describeTransaction(tx = {}) {
  const kind = FLOW_KINDS[tx.flow];
  if (!kind) return null;

  return complete({
    kind,
    flow: FLOW_BY_KIND[kind],
    operationId: String(tx._id || ""),
    ledgerId: tx._id,
    reference: tx.reference || "",
    providerReference: tx.providerReference || "",
    operationAt: readDate(tx.confirmedAt),
    ...expectedProviderLeg(tx),
    ...ratesOfTransaction(tx),
  });
}

/** Paiement d'un invité ; `settlement` porte l'identifiant du grand livre. */
function describeGuestPayment(intent = {}, settlement = null) {
  const currency = upper(intent.currency);
  const target = upper(settlement?.netToVault?.currency);
  const market = Number(settlement?.fx?.marketRate);

  return complete({
    kind: "collection",
    flow: "guest_payment",
    operationId: String(intent._id || ""),
    ledgerId: settlement?._id || null,
    reference: intent.reference || "",
    providerReference: intent.providerReference || "",
    operationAt: readDate(intent.confirmedAt),
    amount: readNumber(intent.amount),
    currency,
    marginCurrency: currency,
    rates: ratesOf(currency, target && target !== currency && market > 0 ? [[target, 1 / market]] : []),
  });
}

/** Remboursement d'un invité : un coût, aucun revenu. */
function describeGuestRefund(refund = {}) {
  const currency = upper(refund.refundSource?.currency);
  return complete({
    kind: "payout",
    flow: "guest_refund",
    operationId: String(refund._id || ""),
    ledgerId: refund._id || null,
    reference: refund.reference || "",
    providerReference: refund.payout?.providerReference || "",
    operationAt: readDate(refund.payout?.settledAt),
    amount: readNumber(refund.refundSource?.amount),
    currency,
    marginCurrency: currency,
    rates: ratesOf(currency, []),
  });
}

/**
 * Ce que dit la relecture du prestataire.
 * @returns {{ fee: number, livemode } | { reason: string, livemode }}
 */
function readCost(operation, retrieval) {
  if (!retrieval || retrieval.outcome !== "ok") return { reason: "unreadable", livemode: null };
  if (!retrieval.found) return { reason: "not_found", livemode: null };
  if (retrieval.multiple || !retrieval.object) return { reason: "multiple", livemode: null };

  const { object } = retrieval;
  const livemode = typeof object.fields?.livemode === "boolean" ? object.fields.livemode : null;

  if (object.canonicalStatus !== "completed") return { reason: "not_final", livemode };
  if (upper(object.currency) !== operation.currency) return { reason: "currency_mismatch", livemode };

  const fee = readNumber(object.fee);
  if (fee === null) return { reason: "fee_missing", livemode };
  if (fee < 0 || fee > operation.amount) return { reason: "fee_invalid", livemode };
  return { fee, livemode };
}

/** 1 h, 2 h, 4 h… puis une fois par jour. */
const retryDelayMs = (attempts) => Math.min(HOUR_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);

/* ── Marge ──────────────────────────────────────────────────────────────── */

const convert = (amount, currency, rates) => {
  if (amount === 0) return 0;
  const rate = rates.get(currency);
  return rate ? amount * rate : null;
};

/**
 * Marge d'UNE opération. `revenues` : net du grand livre, par devise.
 * Sans revenu, la marge s'exprime dans la devise du coût : aucune conversion.
 */
function marginOf(cost, revenues = []) {
  const fee = readNumber(cost.fee);
  if (cost.state !== "known" || fee === null) return { state: "unknown" };

  const earned = revenues.filter((line) => line.amount !== 0);
  if (!earned.length) return { state: "known", currency: cost.currency, revenue: 0, cost: fee, margin: -fee };

  const rates = new Map((cost.rates || []).map((row) => [upper(row.currency), Number(row.rate)]));
  const amounts = earned.map((line) => convert(line.amount, upper(line.currency), rates));
  const converted = convert(fee, upper(cost.currency), rates);

  if (converted === null || amounts.includes(null)) return { state: "unconverted" };

  const revenue = amounts.reduce((sum, amount) => sum + amount, 0);
  return { state: "known", currency: upper(cost.marginCurrency), revenue, cost: converted, margin: revenue - converted };
}

function addTo(map, key, seed, values) {
  const row = map.get(key) || { ...seed };
  for (const [name, value] of Object.entries(values)) row[name] = (row[name] || 0) + value;
  map.set(key, row);
}

const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 10000) / 100 : null);

function finishMargin(row) {
  const { currency } = row;
  return {
    ...row,
    revenue: roundMoney(row.revenue, currency),
    cost: roundMoney(row.cost, currency),
    margin: roundMoney(row.margin, currency),
    marginPercent: percent(row.margin, row.revenue),
  };
}

const MAX_LOSSES = 10;

/**
 * Marge réelle d'une période. Les devises ne sont jamais additionnées entre
 * elles, et ce qui n'a pas pu être compté est rendu, avec son nombre.
 *
 * @param {object[]} costs       lignes du registre
 * @param {Map<string, {currency, amount}[]>} revenueByLedgerId
 */
function buildMarginReport(costs, revenueByLedgerId = new Map()) {
  const flows = new Map();
  const totals = new Map();
  const charged = new Map();
  const losses = [];
  const counts = { known: 0, unknown: 0, unconverted: 0, test: 0 };

  for (const cost of costs) {
    if (cost.livemode === false) counts.test += 1;

    const result = marginOf(cost, revenueByLedgerId.get(String(cost.ledgerId || "")));
    counts[result.state] += 1;
    if (result.state === "unknown") continue;

    addTo(charged, `${cost.flow}:${cost.currency}`, { flow: cost.flow, currency: cost.currency }, {
      operations: 1,
      volume: readNumber(cost.amount) || 0,
      cost: readNumber(cost.fee),
    });
    if (result.state === "unconverted") continue;

    const { currency, revenue, cost: paid, margin } = result;
    const values = { operations: 1, revenue, cost: paid, margin, losing: margin < 0 ? 1 : 0 };
    addTo(flows, `${cost.flow}:${currency}`, { flow: cost.flow, currency }, values);
    addTo(totals, currency, { currency }, values);

    if (margin < 0) losses.push({ reference: cost.reference, flow: cost.flow, operationAt: cost.operationAt, currency, revenue, cost: paid, margin });
  }

  const byName = (a, b) => `${a.currency}:${a.flow || ""}`.localeCompare(`${b.currency}:${b.flow || ""}`);

  return {
    counts,
    totals: [...totals.values()].map(finishMargin).sort(byName),
    flows: [...flows.values()].map(finishMargin).sort(byName),
    charged: [...charged.values()]
      .map((row) => ({
        ...row,
        volume: roundMoney(row.volume, row.currency),
        cost: roundMoney(row.cost, row.currency),
        ratePercent: percent(row.cost, row.volume),
      }))
      .sort(byName),
    losses: losses
      .sort((a, b) => new Date(b.operationAt) - new Date(a.operationAt))
      .slice(0, MAX_LOSSES)
      .map(finishMargin),
  };
}

module.exports = {
  buildMarginReport,
  describeGuestPayment,
  describeGuestRefund,
  describeTransaction,
  marginOf,
  readCost,
  readNumber,
  retryDelayMs,
};
