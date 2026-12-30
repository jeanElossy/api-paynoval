"use strict";

/**
 * SOLDE DE L'ENTREPRISE CHEZ MONERAILS (2026-12-30), lecture seule.
 *
 * C'est de ce solde que partent les versements : vide, ils attendent. Un solde
 * illisible est rendu « illisible », jamais zéro. Gardé 30 s : dix onglets
 * ouverts ne font pas dix appels.
 */

const { describeMonerails } = require("../../providers/monerails/monerailsClient");
const { readBalances } = require("../reconciliation/monerailsReconciliationService");
const { floatThresholdsFromEnv } = require("../reconciliation/monerailsReconciliationRules");
const { SYNC_FLOWS } = require("../monerails/monerailsSyncRules");

let logger = console;
try {
  logger = require("../../logger");
} catch {}

const CACHE_MS = 30 * 1000;
let cached = null;

function defaultDeps() {
  return {
    now: () => Date.now(),
    getBalance: () => require("../../providers/monerails/monerailsClient").getMonerailsClient().client.getBalance(),

    /** Versements refusés faute de solde, fonds des clients réservés. */
    async waitingPayouts() {
      const { getTxConn } = require("../../config/db");
      const Transaction = require("../../models/Transaction")(getTxConn());
      const rows = await Transaction.aggregate([
        {
          $match: {
            mode: "live",
            flow: { $in: [...SYNC_FLOWS] },
            status: "processing",
            "metadata.execution.providerResponse.liquidityHold": true,
          },
        },
        { $group: { _id: "$currencyTarget", operations: { $sum: 1 }, amount: { $sum: "$amountTarget" }, oldestAt: { $min: "$createdAt" } } },
      ]).option({ maxTimeMS: 8000 });
      return rows.map((row) => ({
        currency: row._id || null,
        operations: row.operations,
        amount: Number(String(row.amount)),
        oldestAt: row.oldestAt,
      }));
    },
  };
}

function withThresholds(balances, thresholds) {
  return balances.map(({ currency, available }) => {
    const threshold = thresholds[currency] || null;
    return { currency, available, threshold, low: threshold === null ? null : available < threshold };
  });
}

async function readState(env, deps) {
  if (!describeMonerails(env).apiReady) return { state: "not_configured", balances: [] };

  try {
    const result = await deps.getBalance();
    const balances = result?.outcome === "ok" ? readBalances(result.data) : [];
    // Réponse sans aucune devise lisible : on ne sait pas, on ne dit pas « vide ».
    if (!balances.length) return { state: "unreadable", balances: [] };
    return { state: "ok", balances: withThresholds(balances, floatThresholdsFromEnv(env)) };
  } catch (err) {
    logger.warn?.("[provider-balance] solde Monerails illisible", { code: err?.code || null });
    return { state: "unreadable", balances: [] };
  }
}

async function readProviderBalance({ env = process.env, deps = defaultDeps() } = {}) {
  const now = deps.now();
  if (cached && now - cached.at < CACHE_MS) return cached.value;

  const [state, waiting] = await Promise.all([
    readState(env, deps),
    deps.waitingPayouts().catch((err) => {
      logger.warn?.("[provider-balance] versements en attente illisibles", { message: err?.message || String(err) });
      return null;
    }),
  ]);

  const value = { provider: "monerails", ...state, waitingPayouts: waiting, readAt: new Date(now).toISOString() };
  // Un échec n'est pas gardé : le prochain affichage réessaie.
  cached = state.state === "ok" ? { at: now, value } : null;
  return value;
}

const forgetBalance = () => {
  cached = null;
};

module.exports = { forgetBalance, readProviderBalance };
