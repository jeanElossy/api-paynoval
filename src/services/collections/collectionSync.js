"use strict";

/**
 * REPRISE DES PAIEMENTS D'INVITÉS (2026-12-24).
 *
 * Un paiement par lien public n'a pas de `Transaction` : la reprise des ordres
 * Monerails ne le voyait pas. Un rappel perdu, et l'invité était débité sans que
 * personne ne l'apprenne. À chaque tour :
 *
 *   1. les paiements encore ouverts sont RELUS chez Monerails. Les règles sont
 *      celles des autres encaissements (`monerailsSyncRules`) : une relecture
 *      impossible ne décide rien, un paiement introuvable après le délai de
 *      grâce échoue, un doublon ou une attente de 72 h alerte ;
 *   2. les paiements confirmés mais pas annoncés au backend le sont de nouveau.
 *
 * Tourne sous le verrou de la reprise Monerails (`monerailsSync.js`).
 */

const logger = require("../../logger");
const { sendMoneyAlert } = require("../../utils/alert");
const { ACTIONS, decideSyncAction } = require("../monerails/monerailsSyncRules");
const { RAILS, confirmCollection } = require("./collectionService");
const { announceCollection } = require("./collectionAnnouncement");

const MINUTE = 60 * 1000;
/** Laisse au rappel le temps d'arriver avant de relire. */
const OPEN_AFTER_MS = 10 * MINUTE;
const ANNOUNCE_AFTER_MS = 2 * MINUTE;
const PAGE = 100;

/**
 * Un paiement d'invité est enregistré sous son OPÉRATEUR (wave, orange…), jamais
 * sous « monerails ». Le filtre cherchait « monerails » : il ne trouvait rien, et
 * un rappel perdu laissait l'invité débité sans créditer la cagnotte.
 */
const openFilter = (before) => ({
  rail: "mobilemoney",
  provider: { $in: [...RAILS.mobilemoney] },
  status: { $in: ["created", "pending"] },
  createdAt: { $lte: before },
});

function defaultDeps() {
  const { getTxConn } = require("../../config/db");
  const conn = getTxConn();
  const Model = require("../../models/CollectionIntent")(conn);

  return {
    now: () => Date.now(),
    findOpen: (before) =>
      // La moins récemment relue d'abord : une attente longue ne bloque pas la file.
      Model.find(openFilter(before))
        .sort({ updatedAt: 1 })
        .limit(PAGE)
        .lean(),
    findUnannounced: (before) =>
      Model.find({ status: "succeeded", settledAt: null, confirmedAt: { $lte: before } })
        .sort({ updatedAt: 1 })
        .limit(PAGE)
        .lean(),
    touch: (intent, set = {}) =>
      Model.updateOne(
        { _id: intent._id, status: intent.status },
        { $set: { ...set, updatedAt: new Date() } }
      ),
    retrieve: (args) => require("../../providers/mobilemoney/monerailsAdapter").retrieve(args),
    confirm: (payload) => confirmCollection(conn, payload),
    announce: (intent) => announceCollection(conn, intent),
    alert: sendMoneyAlert,
  };
}

async function readAndDecide(intent, deps) {
  const retrieval = await deps.retrieve(
    intent.providerReference
      ? { kind: "collection", providerReference: intent.providerReference }
      : { kind: "collection", reference: intent.reference }
  );

  return decideSyncAction({
    tx: { providerReference: intent.providerReference },
    candidate: {
      kind: "collection",
      reason: intent.providerReference ? "stale" : "uncertain",
      submittedAt: new Date(intent.createdAt).getTime(),
    },
    retrieval,
    now: deps.now(),
  });
}

async function syncOpen(intent, deps, bilan) {
  const decision = await readAndDecide(intent, deps);

  switch (decision.action) {
    case ACTIONS.SETTLE: {
      const { object } = decision;
      const result = await deps.confirm({
        reference: intent.reference,
        providerReference: object.id,
        // `completed` / `failed`, déjà traduits par l'adaptateur.
        providerStatus: object.canonicalStatus,
        amount: object.amount,
        currency: object.currency,
        amountVerified: true,
      });
      bilan.settled += 1;
      if (result?.outcome === "succeeded") await deps.announce(result.intent);
      return;
    }

    case ACTIONS.RECORD:
      await deps.touch(intent, { providerReference: decision.object.id, status: "pending" });
      bilan.recorded += 1;
      return;

    case ACTIONS.FAIL:
      await deps.touch(intent, {
        status: "failed",
        lastErrorCode: decision.code,
        lastErrorMessage: "Aucun ordre chez le prestataire.",
      });
      bilan.failed += 1;
      return;

    case ACTIONS.ALERT:
      // Une seule alerte par paiement et par motif ; il reste ouvert et relu.
      if (intent.lastErrorCode !== decision.code) {
        void deps.alert({
          type: decision.code,
          reference: intent.reference,
          provider: intent.provider,
          amount: intent.amount,
          currency: intent.currency,
          consequence: "paiement d'un invité au sort inconnu : à vérifier chez le prestataire",
        });
      }
      await deps.touch(intent, { lastErrorCode: decision.code });
      bilan.alerts += 1;
      return;

    default:
      await deps.touch(intent);
      bilan.waiting += 1;
  }
}

async function syncCollectionsOnce({ deps = defaultDeps() } = {}) {
  const bilan = { settled: 0, recorded: 0, failed: 0, alerts: 0, waiting: 0, announced: 0, errors: 0 };
  const now = deps.now();

  const each = async (intents, work) => {
    for (const intent of intents) {
      try {
        await work(intent);
      } catch (err) {
        bilan.errors += 1;
        logger.error("[collection-sync] reprise d'un paiement échouée", {
          reference: intent.reference,
          code: err?.code || null,
          message: err?.message || String(err),
        });
      }
    }
  };

  // Lus AVANT la relecture : un paiement confirmé dans ce tour y est annoncé une fois.
  const unannounced = await deps.findUnannounced(new Date(now - ANNOUNCE_AFTER_MS));

  await each(await deps.findOpen(new Date(now - OPEN_AFTER_MS)), (intent) => syncOpen(intent, deps, bilan));
  await each(unannounced, async (intent) => {
    await deps.announce(intent);
    bilan.announced += 1;
  });

  return bilan;
}

module.exports = { syncCollectionsOnce, openFilter };
