"use strict";

/**
 * ============================================================================
 * RAPPROCHEMENT AVEC MONERAILS — ORCHESTRATION (lecture seule, 2026-12-15)
 * ============================================================================
 *
 * Relit chez Monerails, par leur référence (`client_reference` = notre
 * référence), les ordres mobile money RÉELS récents, et les compare à notre état
 * (`monerailsReconciliationRules.js`). Contrôle aussi le solde Monerails contre
 * les seuils `MONERAILS_FLOAT_ALERT_<DEVISE>`.
 *
 * N'écrit RIEN : ni transaction, ni grand livre, ni registre. Les écarts vont au
 * rapport de réconciliation (`reconciliation_runs`) et au journal.
 *
 * Bornes : au plus `MAX_PER_RUN` relectures par tour (Monerails : 100 requêtes
 * / 10 s par clé) ; une relecture indisponible est comptée « non vérifiable ».
 * API Monerails non prête ⇒ axe SAUTÉ, et le rapport le dit.
 */

const { SYNC_FLOWS, FLOW_KINDS } = require("../monerails/monerailsSyncRules");
const { compareWithMonerails, assessFloat, floatThresholdsFromEnv } = require("./monerailsReconciliationRules");
const { describeMonerails } = require("../../providers/monerails/monerailsClient");
const { fromMinorUnits } = require("../../providers/monerails/monerailsRules");

let logger = console;
try {
  logger = require("../../logger");
} catch {}

const MAX_PER_RUN = 300;

/** Lit un solde Monerails de forme inconnue, sans jamais inventer de chiffre. */
function readBalances(data) {
  const lists = [data?.available, data?.balances, data?.data].filter(Array.isArray);
  const out = [];
  for (const list of lists) {
    for (const item of list) {
      const currency = String(item?.currency || "").toUpperCase();
      const raw = item?.available ?? item?.amount;
      if (!currency || !Number.isSafeInteger(raw)) continue;
      try {
        out.push({ currency, available: fromMinorUnits(raw, currency) });
      } catch {
        // Devise inconnue de nos règles : ignorée, jamais comptée pour zéro.
      }
    }
  }
  return out;
}

function defaultDeps() {
  return {
    async findTransactions({ since, limit }) {
      const runtime = require("../transactions/shared/runtime");
      const { Transaction } = runtime.lazyModels(["Transaction"]);
      return Transaction.find({
        mode: "live",
        flow: { $in: SYNC_FLOWS },
        createdAt: { $gte: since },
        "metadata.execution.submittedAt": { $exists: true },
      })
        .select(
          "_id reference flow status providerReference amount amountSource currencySource " +
            "amountTarget currencyTarget localAmount localCurrencySymbol senderCurrencySymbol"
        )
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();
    },
    retrieve(args) {
      return require("../../providers/mobilemoney/monerailsAdapter").retrieve(args);
    },
    async getBalances() {
      const { getMonerailsClient } = require("../../providers/monerails/monerailsClient");
      const { client } = getMonerailsClient();
      const result = await client.getBalance();
      if (result?.outcome !== "ok") return null;
      return readBalances(result.data);
    },
    now: () => Date.now(),
  };
}

async function reconcileAgainstMonerails({
  sinceHours = 48,
  limit = MAX_PER_RUN,
  env = process.env,
  deps = defaultDeps(),
} = {}) {
  const report = {
    axis: "monerails",
    checked: { monerailsOrders: 0, monerailsUnverifiable: 0 },
    anomalies: [],
  };

  if (!describeMonerails(env).apiReady) {
    return { ...report, skipped: true, reason: "API Monerails non prête : rapprochement non effectué" };
  }

  const since = new Date(deps.now() - Number(sinceHours) * 60 * 60 * 1000);
  const txs = await deps.findTransactions({ since, limit: Math.min(Number(limit) || MAX_PER_RUN, MAX_PER_RUN) });

  for (const tx of txs) {
    const kind = FLOW_KINDS[tx.flow];
    if (!kind || !tx.reference) continue;

    let retrieval;
    try {
      retrieval = await deps.retrieve({ kind, reference: tx.reference });
    } catch (err) {
      retrieval = null;
      logger.warn?.("[reconcile:monerails] relecture impossible", {
        transactionId: String(tx._id),
        message: err?.message || String(err),
      });
    }

    if (!retrieval || retrieval.outcome !== "ok") {
      report.checked.monerailsUnverifiable += 1;
      continue;
    }

    report.checked.monerailsOrders += 1;
    const anomaly = compareWithMonerails(tx, retrieval);
    if (anomaly) report.anomalies.push(anomaly);
  }

  try {
    const balances = await deps.getBalances();
    if (balances === null) {
      logger.warn?.("[reconcile:monerails] solde Monerails illisible : seuil d'alerte non contrôlé");
    } else {
      report.anomalies.push(...assessFloat(balances, floatThresholdsFromEnv(env)));
    }
  } catch (err) {
    logger.warn?.("[reconcile:monerails] solde Monerails indisponible", { message: err?.message || String(err) });
  }

  return report;
}

module.exports = { reconcileAgainstMonerails, readBalances, MAX_PER_RUN };
