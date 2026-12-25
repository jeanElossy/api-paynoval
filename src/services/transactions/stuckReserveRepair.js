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
const { notifyTransactionEvent } = require("./transactionNotificationService");
const { resolveGrossSource } = require("./shared/outboundFailureFunds");
const { stuckReservationQuery } = require("../reconciliation/transactionReconciliationService");

const CLOSED = Object.freeze(["failed", "cancelled"]);

/** Ce qu'on peut faire de cette transaction. PURE. `entries` : ses écritures au grand livre. */
function decideStuckReserve(tx = {}, entries = []) {
  const entryTypes = entries.map((entry) => entry.entryType);
  const review = (reason) => ({ action: "review", reason });

  if (tx.fundsCaptured || tx.beneficiaryCredited) return review("les fonds ont déjà bougé : à rembourser, pas à libérer");
  if (!tx.fundsReserved || tx.reserveReleased) return review("aucune réserve à rendre");
  if (!CLOSED.includes(tx.status)) return review(`encore ouverte (${tx.status}) : l'annuler d'abord, l'argent suivra`);
  if (!entryTypes.includes("RESERVE")) return review("aucune écriture de réservation au grand livre");
  if (entryTypes.some((type) => type !== "RESERVE")) return review("le grand livre porte déjà une suite à cette réservation");

  // Le grand livre fait foi : on ne rend que ce qu'il dit avoir réservé.
  const reserved = entries.filter((entry) => entry.direction === "DEBIT").reduce((sum, entry) => sum + Number(entry.amount), 0);
  if (Math.abs(reserved - resolveGrossSource(tx)) > 0.005) return review("le montant réservé au grand livre n'est pas celui de la transaction");

  const execution = tx.metadata?.execution || {};
  const reachedProvider = Boolean(execution.submittedAt || execution.inFlight || tx.providerReference);
  if (reachedProvider && execution.providerResponse?.ok !== false) {
    return review("partie chez le prestataire sans refus écrit : vérifier chez lui d'abord");
  }

  return { action: "release", reason: "échec certain, argent jamais rendu" };
}

const entriesOf = (transactionId, session = null) =>
  runtime.LedgerEntry.find({ transactionId }).select("entryType direction amount").session(session).lean();

/** Lecture seule. */
async function planStuckReserves({ limit = 500 } = {}) {
  // ⚠️ Le document ENTIER : une projection qui oublie `metadata` fait disparaître
  // la trace du prestataire, et une opération douteuse passe pour « à rendre ».
  const stuck = await runtime.Transaction.find(stuckReservationQuery()).limit(limit).lean();

  const plan = [];
  for (const tx of stuck) plan.push({ tx, ...decideStuckReserve(tx, await entriesOf(tx._id)) });
  return plan;
}

/**
 * Rend la réserve d'UNE transaction, relue et rejugée dans la transaction Mongo.
 * Le client est prévenu dans le même mouvement : il avait reçu l'annulation, pas
 * son argent.
 */
async function releaseStuckReserve(transactionId, { now = new Date(), actor = "script", notify = notifyTransactionEvent } = {}) {
  if (!runtime.canUseSharedSession()) {
    throw createError(503, "Aucune transaction Mongo possible sur cette base : rien n'est écrit.");
  }

  const session = await runtime.startTxSession();
  try {
    return await runtime.runInTransaction(session, async (active) => {
      const tx = await runtime.Transaction.findById(transactionId).session(active);
      const decision = decideStuckReserve(tx || {}, tx ? await entriesOf(tx._id, active) : []);
      if (decision.action !== "release") return { released: false, reason: decision.reason };

      const outcome = await releaseHeldReserve({ tx, session: active, now });
      tx.metadata = {
        ...(tx.metadata || {}),
        reserveRepair: { at: now.toISOString(), actor, amount: outcome.amount, currency: outcome.currency },
      };
      await tx.save({ session: active });
      await notify(tx, "refunded", active, outcome.currency, { senderOnly: true });

      return { ...outcome, transactionId: String(tx._id), reference: tx.reference || null, sender: tx.sender, mode: tx.mode, provider: tx.provider || "paynoval" };
    });
  } finally {
    runtime.safeEndSession?.(session);
  }
}

/** Trace d'audit, APRÈS le commit (le corps de la transaction est rejouable). Rend `{ ok }`, ne lève pas. */
function auditRelease(outcome, { actor, source, log = require("../aml").logTransaction }) {
  return log({
    mode: outcome.mode,
    userId: outcome.sender,
    type: "reserve_repair",
    provider: outcome.provider,
    amount: outcome.amount,
    currency: outcome.currency,
    details: { transactionId: outcome.transactionId, reference: outcome.reference, actor, source },
    transactionId: outcome.transactionId,
  });
}

module.exports = { auditRelease, decideStuckReserve, planStuckReserves, releaseStuckReserve };
