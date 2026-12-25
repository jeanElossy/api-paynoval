"use strict";

/**
 * RENDRE UNE RÉSERVE RESTÉE BLOQUÉE DERRIÈRE UNE TRANSACTION CLOSE (2026-12-25).
 *
 * Avant le 24 décembre 2026, un rejet administratif ou une échéance pouvait
 * fermer un envoi sans rendre l'argent à l'expéditeur. Ces chemins sont corrigés
 * (`shared/heldReserve.js`) ; les opérations d'avant restent bloquées.
 *
 * L'argent est rendu par la fonction de tous les autres chemins, dans une
 * transaction Mongo, avec son écriture `RESERVE_RELEASE`. Rien n'est réécrit
 * (invariant 4).
 *
 * ⚠️ REFUS PAR DÉFAUT : seul un échec CERTAIN est réparé. Un doute (issue
 * inconnue chez le prestataire, écriture déjà passée, statut ouvert) ⇒ « à
 * examiner » : rendre un argent déjà payé le ferait sortir deux fois.
 */

const createError = require("http-errors");

const runtime = require("./shared/runtime");
const { releaseHeldReserve } = require("./shared/heldReserve");
const { stuckReservationQuery } = require("../reconciliation/transactionReconciliationService");

const CLOSED = Object.freeze(["failed", "cancelled"]);

/** Ce qu'on peut faire de cette transaction. PURE. `entryTypes` : ses écritures au grand livre. */
function decideStuckReserve(tx = {}, entryTypes = []) {
  const review = (reason) => ({ action: "review", reason });

  if (tx.fundsCaptured || tx.beneficiaryCredited) return review("les fonds ont déjà bougé : à rembourser, pas à libérer");
  if (!tx.fundsReserved || tx.reserveReleased) return review("aucune réserve à rendre");
  if (!CLOSED.includes(tx.status)) return review(`encore ouverte (${tx.status}) : l'annuler d'abord, l'argent suivra`);
  if (!entryTypes.includes("RESERVE")) return review("aucune écriture de réservation au grand livre");
  if (entryTypes.some((type) => type !== "RESERVE")) return review("le grand livre porte déjà une suite à cette réservation");

  const execution = tx.metadata?.execution || {};
  const reachedProvider = Boolean(execution.submittedAt || execution.inFlight || tx.providerReference);
  if (reachedProvider && execution.providerResponse?.ok !== false) {
    return review("partie chez le prestataire sans refus écrit : vérifier chez lui d'abord");
  }

  return { action: "release", reason: "échec certain, argent jamais rendu" };
}

const entryTypesOf = async (transactionId, session = null) => {
  const entries = await runtime.LedgerEntry.find({ transactionId }).select("entryType").session(session).lean();
  return [...new Set(entries.map((entry) => entry.entryType))];
};

/** Lecture seule. */
async function planStuckReserves({ limit = 500 } = {}) {
  // ⚠️ Le document ENTIER : une projection qui oublie `metadata` fait disparaître
  // la trace du prestataire, et une opération douteuse passe pour « à rendre ».
  const stuck = await runtime.Transaction.find(stuckReservationQuery()).limit(limit).lean();

  const plan = [];
  for (const tx of stuck) plan.push({ tx, ...decideStuckReserve(tx, await entryTypesOf(tx._id)) });
  return plan;
}

/** Rend la réserve d'UNE transaction, relue et rejugée dans la transaction Mongo. */
async function releaseStuckReserve(transactionId, { now = new Date(), actor = "script" } = {}) {
  if (!runtime.canUseSharedSession()) {
    throw createError(503, "Aucune transaction Mongo possible sur cette base : rien n'est écrit.");
  }

  const session = await runtime.startTxSession();
  try {
    return await runtime.runInTransaction(session, async (active) => {
      const tx = await runtime.Transaction.findById(transactionId).session(active);
      const decision = decideStuckReserve(tx || {}, tx ? await entryTypesOf(tx._id, active) : []);
      if (decision.action !== "release") return { released: false, reason: decision.reason };

      const outcome = await releaseHeldReserve({ tx, session: active, now });
      tx.metadata = {
        ...(tx.metadata || {}),
        reserveRepair: { at: now.toISOString(), actor, amount: outcome.amount, currency: outcome.currency },
      };
      await tx.save({ session: active });

      return { ...outcome, transactionId: String(tx._id), reference: tx.reference || null, sender: tx.sender, mode: tx.mode };
    });
  } finally {
    runtime.safeEndSession?.(session);
  }
}

module.exports = { decideStuckReserve, planStuckReserves, releaseStuckReserve };
