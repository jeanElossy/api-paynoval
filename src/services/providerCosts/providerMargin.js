"use strict";

/**
 * MARGE RÉELLE D'UNE PÉRIODE (2026-12-30), lecture seule.
 *
 * Coûts : registre `ProviderCost`. Revenus : GRAND LIVRE (frais et change, moins
 * les contre-passations), qui fait foi. Le calcul est dans `providerCostRules`.
 */

const { liveOnlyFilter } = require("../../utils/accountMode");
const { countOperations } = require("./providerCostSources");
const { buildMarginReport, readNumber } = require("./providerCostRules");

const DAY_MS = 86400000;
const WINDOWS = Object.freeze({ "7d": 7, "30d": 30, "90d": 90 });
const DEFAULT_WINDOW = "30d";
/** Au-delà, le rapport le DIT (`truncated`) au lieu de rendre un total partiel. */
const MAX_ROWS = 20000;
const CHUNK = 1000;
const TIMEOUT_MS = 8000;

const REVENUE_TYPES = ["FEE_REVENUE", "FX_REVENUE", "REVERSAL"];

function defaultDeps() {
  const { getTxConn } = require("../../config/db");
  const conn = getTxConn();
  const Cost = require("../../models/ProviderCost")(conn);
  const LedgerEntry = require("../../models/LedgerEntry")(conn);

  return {
    now: () => Date.now(),
    countOperations: (since) => countOperations(conn, since),
    findCosts: (since) =>
      Cost.find({ operationAt: { $gte: since } })
        .sort({ operationAt: -1 })
        .limit(MAX_ROWS + 1)
        .select("-_id flow reference operationAt ledgerId amount currency state fee livemode marginCurrency rates")
        .lean()
        .maxTimeMS(TIMEOUT_MS),
    findRevenues: (ids) =>
      LedgerEntry.find({
        ...liveOnlyFilter(),
        transactionId: { $in: ids },
        accountType: "TREASURY",
        entryType: { $in: REVENUE_TYPES },
        status: "POSTED",
      })
        .select("-_id transactionId direction amount currency")
        .lean()
        .maxTimeMS(TIMEOUT_MS),
  };
}

/** Net par opération et par devise. Un montant illisible arrête le rapport. */
async function loadRevenues(costs, deps) {
  const ids = costs.map((cost) => cost.ledgerId).filter(Boolean);
  const byLedgerId = new Map();

  for (let start = 0; start < ids.length; start += CHUNK) {
    for (const entry of await deps.findRevenues(ids.slice(start, start + CHUNK))) {
      const amount = readNumber(entry.amount);
      if (amount === null) throw Object.assign(new Error("Revenu illisible au grand livre."), { code: "LEDGER_AMOUNT_UNREADABLE" });

      const key = String(entry.transactionId);
      const lines = byLedgerId.get(key) || new Map();
      const signed = entry.direction === "DEBIT" ? -amount : amount;
      lines.set(entry.currency, (lines.get(entry.currency) || 0) + signed);
      byLedgerId.set(key, lines);
    }
  }

  return new Map([...byLedgerId].map(([key, lines]) => [key, [...lines].map(([currency, amount]) => ({ currency, amount }))]));
}

const pickWindow = (raw) => (Object.hasOwn(WINDOWS, String(raw || "")) ? String(raw) : DEFAULT_WINDOW);

async function readProviderMargin({ window, deps = defaultDeps() } = {}) {
  const key = pickWindow(window);
  const now = deps.now();
  const since = new Date(now - WINDOWS[key] * DAY_MS);

  const [operations, rows] = await Promise.all([deps.countOperations(since), deps.findCosts(since)]);
  const costs = rows.slice(0, MAX_ROWS);
  const { counts, ...report } = buildMarginReport(costs, await loadRevenues(costs, deps));

  return {
    window: key,
    since: since.toISOString(),
    readAt: new Date(now).toISOString(),
    truncated: rows.length > MAX_ROWS,
    coverage: {
      operations: Math.max(operations, costs.length),
      ...counts,
      // Confirmées, pas encore relevées chez le prestataire.
      notRead: Math.max(0, operations - costs.length),
    },
    ...report,
  };
}

module.exports = { DEFAULT_WINDOW, WINDOWS, pickWindow, readProviderMargin };
