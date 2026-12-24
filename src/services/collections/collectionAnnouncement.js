"use strict";

/**
 * ANNONCER UN ENCAISSEMENT CONFIRMÉ, PUIS LE MARQUER RÉGLÉ (2026-12-24).
 *
 * Un seul chemin pour le rappel du prestataire et pour la reprise périodique.
 * `settledAt` n'est posé qu'APRÈS l'accord du backend : tant qu'il manque,
 * l'encaissement sera annoncé de nouveau. Le backend dédoublonne sur la
 * référence, une seconde annonce ne crédite donc rien deux fois.
 */

const createError = require("http-errors");

const logger = require("../../logger");
const { sendMoneyAlert } = require("../../utils/alert");
const { markCollectionSettled } = require("./collectionService");
const { notifyCagnotteParticipation } = require("./collectionNotifier");

const ALERT_AT_ATTEMPT = 3;

function defaultDeps(conn) {
  return {
    notify: notifyCagnotteParticipation,
    markSettled: (reference, settlement) => markCollectionSettled(conn, reference, settlement),
    async countFailure(intent) {
      const Model = require("../../models/CollectionIntent")(conn);
      const doc = await Model.findOneAndUpdate(
        { _id: intent._id },
        { $inc: { announceAttempts: 1 } },
        { returnDocument: "after" }
      ).lean();
      return Number(doc?.announceAttempts || 0);
    },
    alert: sendMoneyAlert,
  };
}

async function announceCollection(conn, intent, deps = defaultDeps(conn)) {
  if (intent.purpose !== "cagnotte_participation") {
    /**
     * Table CLOSE. Un motif inconnu ne se devine pas : on ne saurait pas QUI
     * prévenir. Mieux vaut une erreur bruyante qu'un encaissement orphelin.
     */
    throw createError(500, `Encaissement confirmé de motif inconnu : ${intent.purpose}`);
  }

  let announcement;
  try {
    announcement = await deps.notify(intent);
  } catch (err) {
    const attempts = await deps.countFailure(intent).catch((countErr) => {
      logger.error("[collection] échec d'annonce non compté", { reference: intent.reference, message: countErr?.message });
      return 0;
    });

    if (attempts === ALERT_AT_ATTEMPT) {
      void deps.alert({
        type: "COLLECTION_NOT_ANNOUNCED",
        reference: intent.reference,
        provider: intent.provider,
        amount: intent.amount,
        currency: intent.currency,
        code: err?.code || "",
        consequence: "un invité a payé et sa cagnotte n'est pas créditée ; les annonces continuent",
      });
    }
    throw err;
  }

  await deps.markSettled(intent.reference, announcement.reference || "");
  return announcement;
}

module.exports = { announceCollection, ALERT_AT_ATTEMPT };
