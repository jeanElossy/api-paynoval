"use strict";

/**
 * ============================================================================
 * REPRISE DES ORDRES MONERAILS — L'ORCHESTRATION
 * ============================================================================
 *
 * Les décisions vivent dans `monerailsSyncRules.js` (pur, testé). Ici, on les
 * exécute — et UNIQUEMENT par les chemins existants :
 *
 *   - régler / enregistrer / constater un échec → `settleExternalTransaction`,
 *     le moteur de règlement UNIQUE (mêmes gardes : frontière des modes,
 *     identité du règlement, drapeaux monétaires, rejeu d'un même événement
 *     sans effet). La reprise n'écrit donc ni grand livre ni solde elle-même ;
 *   - renvoyer / réessayer un versement → `submitExternalExecution`, le chemin
 *     d'exécution UNIQUE (même garde de réclamation, même persistance, fonds
 *     rendus sur un refus).
 *
 * Elle ne touche pas le registre des rappels (`provider_webhook_events`) : son
 * invariant (« n'y entre qu'un événement authentifié par signature ») reste
 * intact. Sa source de vérité est une relecture par l'API Monerails,
 * authentifiée par notre clé.
 *
 * Un seul tour à la fois sur l'ensemble des instances (`withCronLock` : TTL et
 * propriétaire). Chaque transaction est traitée isolément : une erreur sur
 * l'une ne bloque pas les autres, et se journalise sans donnée personnelle.
 */

const { withCronLock } = require("../cronLock");
const { WORKERS, declareWorker } = require("../workerMetrics");
const { describeMonerails } = require("../../providers/monerails/monerailsClient");
const { syncCollectionsOnce } = require("../collections/collectionSync");
const {
  ACTIONS,
  SYNC_FLOWS,
  UNSENT_PROVIDER_STATUSES,
  classifyCandidate,
  watchedOrderKind,
  hasFinalVerdict,
  decideSyncAction,
  settlementPayloadFor,
  failurePayloadFor,
} = require("./monerailsSyncRules");

let logger = console;
try {
  logger = require("../../logger");
} catch {}

const JOB_NAME = "monerails-sync";
/** Transactions lues par page, et pages par tour. */
const DEFAULT_LIMIT = 100;
const MAX_PAGES = 20;
/** Ordre regardé par son client : écart entre deux relectures, et relectures en même temps (Monerails : 100 appels / 10 s). */
const WATCH_GAP_MS = 5000;
const WATCH_MAX_PARALLEL = 5;

function defaultDeps() {
  const txModel = () => {
    const runtime = require("../transactions/shared/runtime");
    return runtime.lazyModels(["Transaction"]).Transaction;
  };

  return {
    async findCandidates(limit, afterId = null) {
      return txModel()
        .find({
          mode: "live",
          flow: { $in: SYNC_FLOWS },
          ...(afterId ? { _id: { $gt: afterId } } : {}),
          $or: [
            { status: "processing", "metadata.execution.submittedAt": { $exists: true } },
            { status: "processing", "metadata.execution.inFlight": true },
            {
              status: { $in: ["pending", "processing"] },
              providerStatus: { $in: [...UNSENT_PROVIDER_STATUSES] },
              fundsReserved: true,
              reserveReleased: { $ne: true },
            },
          ],
        })
        .sort({ _id: 1 })
        .limit(limit)
        .lean();
    },

    /** Écriture CONDITIONNELLE : rien si la transaction a changé d'état entre-temps. */
    async updateSyncState(transactionId, set) {
      const res = await txModel().updateOne(
        { _id: transactionId, status: { $in: ["pending", "processing"] } },
        { $set: set }
      );
      return Number(res?.matchedCount ?? res?.n ?? 0) > 0;
    },

    retrieve(args) {
      return require("../../providers/mobilemoney/monerailsAdapter").retrieve(args);
    },

    settle(payload) {
      return require("../../controllers/externalSettlementController").settleExternalTransaction(payload);
    },

    execute(transactionId) {
      return require("../transactions/handlers/submitExternalExecution").submitExternalExecution({
        req: null,
        transactionId,
        // Peut reprendre un envoi abandonné par un processus mort (même clé).
        resume: true,
      });
    },

    now: () => Date.now(),
  };
}

async function applyDecision({ tx, candidate, decision, deps, now, bilan }) {
  const transactionId = String(tx._id);
  const sync = tx.metadata?.monerailsSync || {};

  switch (decision.action) {
    case ACTIONS.SETTLE:
    case ACTIONS.RECORD:
      await deps.settle(settlementPayloadFor(tx, candidate.kind, decision.object));
      bilan[decision.action === ACTIONS.SETTLE ? "settled" : "recorded"] += 1;
      return;

    case ACTIONS.FAIL:
      logger.warn?.("[monerails-sync] échec constaté : aucun ordre chez Monerails", {
        transactionId,
        code: decision.code,
      });
      await deps.settle(failurePayloadFor(tx, decision.code));
      bilan.failed += 1;
      return;

    case ACTIONS.RESUBMIT: {
      const claimed = await deps.updateSyncState(tx._id, {
        "metadata.monerailsSync.lastAttemptAt": new Date(now),
        "metadata.monerailsSync.resubmits": (Number(sync.resubmits) || 0) + 1,
      });
      if (!claimed) return;
      // MÊME essai ⇒ MÊME clé d'idempotence : Monerails ne crée pas de doublon.
      await deps.execute(transactionId);
      bilan.resubmitted += 1;
      return;
    }

    case ACTIONS.RETRY: {
      const claimed = await deps.updateSyncState(tx._id, {
        "metadata.providerAttempt": decision.attempt,
        "metadata.monerailsSync.lastAttemptAt": new Date(now),
        "metadata.monerailsSync.holdSince": new Date(decision.holdSince),
      });
      if (!claimed) return;
      await deps.execute(transactionId);
      bilan.retried += 1;
      return;
    }

    case ACTIONS.ALERT:
      logger.error?.("[monerails-sync] ANOMALIE — intervention requise", {
        transactionId,
        reference: tx.reference || null,
        code: decision.code,
      });
      bilan.alerts += 1;
      return;

    default:
      // Attente : on fige le début d'une attente de liquidité dès sa détection
      // (chaque nouvel essai réécrit `submittedAt`).
      if (decision.holdSince && !sync.holdSince) {
        await deps.updateSyncState(tx._id, {
          "metadata.monerailsSync.holdSince": new Date(decision.holdSince),
        });
      }
      bilan.waiting += 1;
  }
}

/** Parcourt les candidats page par page, bornés par tour. */
async function* eachCandidate(deps, limit) {
  let afterId = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const txs = await deps.findCandidates(limit, afterId);
    yield* txs;
    if (txs.length < limit) return;
    afterId = txs[txs.length - 1]._id;
  }

  logger.error?.(`[monerails-sync] plus de ${MAX_PAGES * limit} ordres à relire en un tour : le reste attend le tour suivant`);
}

/** Un tour de reprise, sans verrou (le verrou est posé par `runMonerailsSyncOnce`). */
async function syncMonerailsOnce({ deps = defaultDeps(), limit = DEFAULT_LIMIT } = {}) {
  const now = deps.now();
  const bilan = {
    examined: 0,
    settled: 0,
    recorded: 0,
    resubmitted: 0,
    retried: 0,
    failed: 0,
    alerts: 0,
    waiting: 0,
    errors: 0,
    liquidityHolds: 0,
  };

  /**
   * TOUTES les pages, pas les 100 plus anciennes (2026-12-24) : cent ordres en
   * attente longue suffisaient à ce que les suivants ne soient jamais relus.
   */
  for await (const tx of eachCandidate(deps, limit)) {
    const candidate = classifyCandidate(tx, now);
    if (!candidate) continue;

    bilan.examined += 1;
    if (candidate.reason === "liquidity") bilan.liquidityHolds += 1;

    try {
      const retrieval = await deps.retrieve(
        candidate.reason === "stale"
          ? { kind: candidate.kind, providerReference: tx.providerReference }
          : { kind: candidate.kind, reference: tx.reference }
      );
      const decision = decideSyncAction({ tx, candidate, retrieval, now });
      await applyDecision({ tx, candidate, decision, deps, now, bilan });
    } catch (err) {
      bilan.errors += 1;
      logger.error?.("[monerails-sync] reprise d'une transaction échouée", {
        transactionId: String(tx._id),
        message: err?.message || String(err),
      });
    }
  }

  if (bilan.liquidityHolds > 0) {
    logger.error?.(
      `[monerails-sync] SOLDE MONERAILS INSUFFISANT — ${bilan.liquidityHolds} versement(s) en attente, ` +
        "fonds des expéditeurs réservés. Alimenter le solde Monerails : nouvel essai toutes les 15 min, " +
        "remboursement automatique après 24 h."
    );
  }

  return bilan;
}

async function runMonerailsSyncOnce(options = {}) {
  const ttlMs = Number(process.env.MONERAILS_SYNC_LOCK_TTL_MS || 10 * 60 * 1000);
  return withCronLock(
    JOB_NAME,
    async () => {
      const bilan = await syncMonerailsOnce(options);
      // Paiements d'invités : aucune `Transaction`, donc jamais relus jusqu'ici.
      const collections = await syncCollectionsOnce(options.collections);
      return { ...bilan, collections };
    },
    { ttlMs }
  );
}

/** Dernière relecture de chaque ordre regardé, dans ce processus. */
const watchedAt = new Map();
let watching = 0;

/**
 * LE CLIENT ATTEND SON RÉSULTAT (2026-12-26) : il regarde son opération, on
 * demande le verdict à Monerails au lieu d'attendre seulement leur rappel
 * (Stripe : relire l'objet au retour du client, en plus du webhook). Un rappel
 * absent laissait un dépôt validé « en attente » pendant 30 minutes.
 *
 * Ne RÈGLE que sur un verdict final relu, par le moteur unique : si le rappel
 * arrive au même moment, un seul des deux crédite. Ne renvoie rien, n'échoue
 * rien de lui-même, ne lève jamais.
 */
async function refreshWatchedOrder(tx, { deps = defaultDeps(), disabled = syncDisabledReason() } = {}) {
  const kind = disabled ? null : watchedOrderKind(tx);
  if (!kind || watching >= WATCH_MAX_PARALLEL) return false;

  const transactionId = String(tx._id);
  const now = deps.now();
  for (const [id, at] of watchedAt) if (now - at >= WATCH_GAP_MS) watchedAt.delete(id);
  if (watchedAt.has(transactionId)) return false;
  watchedAt.set(transactionId, now);

  watching += 1;
  try {
    const retrieval = await deps.retrieve({ kind, providerReference: tx.providerReference });
    if (!hasFinalVerdict(retrieval)) return false;

    await deps.settle(settlementPayloadFor(tx, kind, retrieval.object));
    logger.info?.("[monerails-sync] verdict relu pendant que le client attendait, avant tout rappel", {
      transactionId,
      status: retrieval.object.status,
    });
    return true;
  } catch (err) {
    logger.error?.("[monerails-sync] relecture d'un ordre regardé échouée", {
      transactionId,
      message: err?.message || String(err),
    });
    return false;
  } finally {
    watching -= 1;
  }
}

/**
 * Pourquoi la reprise ne tourne-t-elle pas ? `null` si elle doit tourner.
 * Pur : lu par le démarrage et par les tests.
 */
function syncDisabledReason(env = process.env) {
  if (String(env.MONERAILS_SYNC_WORKER ?? "").trim().toLowerCase() === "false") {
    return "MONERAILS_SYNC_WORKER=false";
  }

  if (!describeMonerails(env).apiReady) return "API Monerails non prête";

  return null;
}

/**
 * Démarre la reprise. ACTIVE dès que l'API Monerails est prête — interrupteur :
 * `MONERAILS_SYNC_WORKER=false`.
 *
 * Pourquoi active par défaut, à la différence de `settlementReplay` : le rejeu
 * rejoue des rappels stockés, une situation d'exception ; la reprise est le
 * chemin NORMAL d'achèvement des ordres d'un agrégateur (relecture
 * complémentaire des webhooks, pratique de Stripe et Adyen). Éteinte, une issue
 * inconnue ou une attente de liquidité gèlerait les fonds sans fin.
 */
function startMonerailsSyncWorker({
  env = process.env,
  intervalMs = Number(env.MONERAILS_SYNC_INTERVAL_MS || 5 * 60 * 1000),
  runOnce = runMonerailsSyncOnce,
} = {}) {
  const reason = syncDisabledReason(env);

  if (reason) {
    logger.warn?.(
      `[monerails-sync] reprise INACTIVE (${reason}) — CONSÉQUENCE : un ordre mobile money à ` +
        "l'issue inconnue ou en attente de liquidité restera « en cours », fonds réservés, " +
        "jusqu'à une intervention."
    );
    declareWorker(WORKERS.MONERAILS_SYNC, { enabled: false, logger });
    return null;
  }

  const period = Math.max(60_000, Number(intervalMs) || 5 * 60 * 1000);
  const metrics = declareWorker(WORKERS.MONERAILS_SYNC, { periodMs: period, logger });

  const tick = async () => {
    try {
      await metrics.record(() => runOnce());
    } catch (err) {
      logger.error?.("[monerails-sync] tour échoué", { message: err?.message || err });
    }
  };

  const timer = setInterval(tick, period);
  if (typeof timer.unref === "function") timer.unref();

  logger.warn?.(
    `[monerails-sync] reprise ACTIVE — un tour toutes les ${Math.round(period / 60000)} min. ` +
      "Ce worker DÉPLACE DE L'ARGENT : il règle sur relecture Monerails, renvoie un versement incertain " +
      "(même clé), réessaie une attente de liquidité 24 h puis rembourse. Interrupteur : MONERAILS_SYNC_WORKER=false."
  );

  return {
    tick,
    stop() {
      clearInterval(timer);
      logger.info?.("[monerails-sync] reprise arrêtée");
    },
  };
}

module.exports = {
  JOB_NAME,
  syncMonerailsOnce,
  runMonerailsSyncOnce,
  refreshWatchedOrder,
  syncDisabledReason,
  startMonerailsSyncWorker,
};
