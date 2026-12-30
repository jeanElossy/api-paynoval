"use strict";

/**
 * RELEVÉ DES COÛTS PRESTATAIRES (2026-12-30).
 *
 * Monerails ne donne sa commission que sur l'ordre réussi : on relit chaque
 * opération CONFIRMÉE et on inscrit `fee` au registre `ProviderCost`.
 *
 * Lecture seule côté argent : ni transaction, ni grand livre, ni solde. Une
 * panne ici laisse des coûts « inconnus », affichés comme tels, et ne retarde
 * aucun paiement (verrou à part, après la reprise des ordres).
 *
 * Bornes : 90 jours d'historique, `MAX_PER_RUN` relectures par tour, un tour
 * toutes les 15 minutes.
 */

const { withCronLock } = require("../cronLock");
const rules = require("./providerCostRules");

let logger = console;
try {
  logger = require("../../logger");
} catch {}

const JOB_NAME = "provider-costs";
const PROVIDER = "monerails";
const DAY_MS = 86400000;
const LOOKBACK_MS = 90 * DAY_MS;
/** Reprise sept jours avant la dernière opération relevée : un paiement d'invité crédité tard n'est pas oublié. */
const OVERLAP_MS = 7 * DAY_MS;
const MAX_PER_RUN = 100;
const EVERY_MS = 15 * 60 * 1000;
const LOCK_TTL_MS = 10 * 60 * 1000;

function defaultDeps() {
  const { getTxConn } = require("../../config/db");
  const { loadOperations } = require("./providerCostSources");
  const Cost = require("../../models/ProviderCost")(getTxConn());

  return {
    now: () => Date.now(),

    async lastOperationAt(flows) {
      const row = await Cost.findOne({ provider: PROVIDER, flow: { $in: flows } })
        .sort({ operationAt: -1 })
        .select("operationAt")
        .lean();
      return row?.operationAt || null;
    },

    loadOperations: (source, since) => loadOperations(getTxConn(), source, since),

    async knownIds(operations) {
      const rows = await Cost.find({ provider: PROVIDER, operationId: { $in: operations.map((op) => op.operationId) } })
        .select("operationId")
        .lean();
      return new Set(rows.map((row) => row.operationId));
    },

    findDue: (now, limit) =>
      Cost.find({
        provider: PROVIDER,
        state: "unknown",
        nextAttemptAt: { $lte: new Date(now) },
        operationAt: { $gte: new Date(now - LOOKBACK_MS) },
      })
        .sort({ nextAttemptAt: 1 })
        .limit(limit)
        .lean(),

    /** Un doublon (autre instance) est refusé par l'index unique : ce n'est pas une erreur. */
    async insert(row) {
      try {
        await Cost.create(row);
        return true;
      } catch (err) {
        if (err?.code === 11000) return false;
        throw err;
      }
    },

    async update(id, set) {
      const res = await Cost.updateOne({ _id: id, state: "unknown" }, { $set: set });
      return res.modifiedCount === 1;
    },

    retrieve: (args) => require("../../providers/mobilemoney/monerailsAdapter").retrieve(args),
  };
}

/** Relit un ordre. Une exception vaut « illisible » : jamais un coût de zéro. */
async function readFromProvider(operation, deps) {
  const { kind, providerReference, reference } = operation;
  try {
    const retrieval = await deps.retrieve(providerReference ? { kind, providerReference } : { kind, reference });
    return rules.readCost({ ...operation, amount: rules.readNumber(operation.amount) }, retrieval);
  } catch (err) {
    logger.warn?.("[provider-costs] relecture impossible", { reference, code: err?.code || null });
    return { reason: "unreadable", livemode: null };
  }
}

function outcomeFields(cost, attempts, now) {
  const base = { attempts, livemode: cost.livemode };
  if (cost.reason) {
    return { ...base, state: "unknown", unknownReason: cost.reason, nextAttemptAt: new Date(now + rules.retryDelayMs(attempts)) };
  }
  return { ...base, state: "known", fee: cost.fee, unknownReason: null, nextAttemptAt: null, knownAt: new Date(now) };
}

const count = (summary, cost) => {
  summary[cost.reason ? "unknown" : "known"] += 1;
};

async function collectSource(source, deps, now, budget, summary) {
  const last = await deps.lastOperationAt(source.flows);
  const oldest = now - LOOKBACK_MS;
  const since = new Date(last ? Math.max(new Date(last).getTime() - OVERLAP_MS, oldest) : oldest);

  for await (const { operations, unreadable } of deps.loadOperations(source.name, since)) {
    summary.incomplete += unreadable;
    const known = await deps.knownIds(operations);

    for (const operation of operations) {
      if (known.has(operation.operationId)) continue;
      if (summary.read >= budget) return;

      summary.read += 1;
      const cost = await readFromProvider(operation, deps);
      await deps.insert({ provider: PROVIDER, ...operation, ...outcomeFields(cost, 1, now) });
      count(summary, cost);
    }
  }
}

/** Les coûts encore inconnus, relus à intervalle croissant. */
async function retryUnknown(deps, now, budget, summary) {
  const due = await deps.findDue(now, Math.max(0, budget - summary.read));
  for (const row of due) {
    summary.read += 1;
    const cost = await readFromProvider(row, deps);
    await deps.update(row._id, outcomeFields(cost, row.attempts + 1, now));
    count(summary, cost);
  }
}

const SOURCES = Object.freeze([
  { name: "transactions", flows: ["deposit", "payout"] },
  { name: "guestPayments", flows: ["guest_payment"] },
  { name: "guestRefunds", flows: ["guest_refund"] },
]);

async function collectProviderCosts({ deps = defaultDeps(), limit = MAX_PER_RUN } = {}) {
  const now = deps.now();
  const summary = { read: 0, known: 0, unknown: 0, incomplete: 0, errors: 0 };

  // Les reprises d'abord, sur la moitié du tour au plus : un arriéré ne bloque ni l'un ni l'autre.
  await retryUnknown(deps, now, Math.ceil(limit / 2), summary);

  for (const source of SOURCES) {
    try {
      await collectSource(source, deps, now, limit, summary);
    } catch (err) {
      summary.errors += 1;
      logger.error?.("[provider-costs] relevé interrompu — CONSÉQUENCE : la marge réelle affichera ces opérations comme non relevées", {
        source: source.name,
        message: err?.message || String(err),
      });
    }
  }

  if (summary.unknown || summary.incomplete) {
    logger.warn?.("[provider-costs] coûts non lus chez le prestataire : exclus de la marge, relus plus tard", summary);
  }
  return summary;
}

let lastRunAt = 0;

/** Un tour sous verrou, au plus tous les quarts d'heure. Ne lève jamais. */
async function runProviderCostsOnce({ now = Date.now(), collect = collectProviderCosts, lock = withCronLock } = {}) {
  if (now - lastRunAt < EVERY_MS) return null;
  lastRunAt = now;

  try {
    return await lock(JOB_NAME, () => collect(), { ttlMs: LOCK_TTL_MS });
  } catch (err) {
    logger.error?.("[provider-costs] tour échoué — CONSÉQUENCE : coûts prestataires non relevés, nouvel essai dans 15 min", {
      message: err?.message || String(err),
    });
    return null;
  }
}

module.exports = { JOB_NAME, MAX_PER_RUN, PROVIDER, collectProviderCosts, runProviderCostsOnce };
