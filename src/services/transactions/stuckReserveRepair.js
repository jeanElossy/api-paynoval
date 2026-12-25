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
const { resolveGrossSource, resolveSourceCurrency } = require("./shared/outboundFailureFunds");
const { stuckReservationQuery } = require("../reconciliation/transactionReconciliationService");
const { beforeAnyProvider, canAskProvider, hasSubmissionTrace, readProviderVerdict, submissionOf, wasSimulated } = require("./providerVerdict");

const CLOSED = Object.freeze(["failed", "cancelled"]);

/** Verdicts du prestataire qui prouvent que l'argent n'est pas sorti. */
const NOT_PAID = Object.freeze({ NOT_SENT: "ordre inconnu du prestataire : rien n'est parti", REFUSED: "refusé par le prestataire" });
const DOUBTS = Object.freeze({
  PAID: "PAYÉ par le prestataire : ne rien rendre",
  PENDING: "toujours en cours chez le prestataire",
  UNREACHABLE: "le prestataire n'a pas répondu",
  UNCLEAR: "réponses contradictoires du prestataire",
});

/**
 * Ce qu'on peut faire de cette transaction. PURE. `entries` : ses écritures au
 * grand livre. `claimed` : le destinataire a-t-il accepté (`null` : aucun accord
 * n'était demandé). `verdict` : la réponse du prestataire (`providerVerdict.js`), si on
 * la lui a demandée. `code` : pour l'écran.
 */
function decideStuckReserve(tx = {}, { entries = [], claimed = null } = {}, verdict = null) {
  const entryTypes = entries.map((entry) => entry.entryType);
  const review = (code, reason) => ({ action: "review", code, reason });

  if (tx.fundsCaptured || tx.beneficiaryCredited) return review("FUNDS_MOVED", "les fonds ont déjà bougé : à rembourser, pas à libérer");
  if (tx.reserveReleased) return review("RETURNED", "argent déjà rendu");
  if (!tx.fundsReserved) return review("NOTHING_HELD", "aucune réserve à rendre");
  if (!CLOSED.includes(tx.status)) return review("STILL_OPEN", `encore ouverte (${tx.status}) : l'annuler d'abord, l'argent suivra`);
  if (!entryTypes.includes("RESERVE")) return review("NO_RESERVE_ENTRY", "aucune écriture de réservation au grand livre");
  if (entryTypes.some((type) => type !== "RESERVE")) return review("LEDGER_SEQUEL", "le grand livre porte déjà une suite à cette réservation");

  // Le grand livre fait foi : on ne rend que ce qu'il dit avoir réservé.
  const reserved = entries.filter((entry) => entry.direction === "DEBIT").reduce((sum, entry) => sum + Number(entry.amount), 0);
  if (Math.abs(reserved - resolveGrossSource(tx)) > 0.005) return review("AMOUNT_MISMATCH", "le montant réservé au grand livre n'est pas celui de la transaction");

  const release = (reason) => ({ action: "release", code: "READY", reason });
  if (tx.metadata?.execution?.providerResponse?.ok === false) return release("refus écrit du prestataire, argent jamais rendu");
  if (wasSimulated(tx)) return release("envoi simulé par PayNoval, aucun prestataire branché");
  if (!hasSubmissionTrace(tx)) {
    // Un transfert vers un tiers ne part qu'APRÈS l'accord du destinataire.
    if (claimed === false) return release("le destinataire n'a jamais accepté : rien n'est parti");
    if (beforeAnyProvider(tx)) return release("aucun prestataire réel n'était branché à cette date");
    if (!canAskProvider(tx)) return release("jamais remise à un prestataire");
  }
  if (NOT_PAID[verdict]) return release(NOT_PAID[verdict]);
  if (verdict) return review(`PROVIDER_${verdict}`, DOUBTS[verdict]);
  if (canAskProvider(tx)) return { action: "verify", code: "PROVIDER_TO_VERIFY", reason: "partie chez le prestataire : il sera interrogé avant de rendre l'argent" };
  return review("PROVIDER_UNCONFIRMED", "partie chez le prestataire sans refus écrit : vérifier chez lui d'abord");
}

const ClaimModel = () => require("../../models/TransferClaim")(runtime.txConn);

/** L'accord est noté sur la transaction AVANT l'envoi, dans la même écriture que le statut. */
const claimedOf = (tx, claims) => (claims.length ? Boolean(tx.claimedByRecipientAt || claims.some((claim) => claim.claimedAt)) : null);

/** Ce que nos bases disent de ces transactions, une ligne par identifiant. */
async function factsOf(txs, session = null) {
  const ids = txs.map((tx) => tx._id);
  const entries = await runtime.LedgerEntry.find({ transactionId: { $in: ids } }).select("transactionId entryType direction amount").session(session).lean();
  const claims = await ClaimModel().find({ transaction: { $in: ids } }).select("transaction claimedAt").session(session).lean();
  return new Map(
    txs.map((tx) => {
      const id = String(tx._id);
      return [
        id,
        {
          entries: entries.filter((entry) => String(entry.transactionId) === id),
          claimed: claimedOf(tx, claims.filter((claim) => String(claim.transaction) === id)),
        },
      ];
    })
  );
}

const factsOfOne = async (tx, session = null) => (tx ? (await factsOf([tx], session)).get(String(tx._id)) : {});

/** Lecture seule. `ask` : interroge aussi le prestataire pour les envois partis chez lui. */
async function planStuckReserves({ limit = 500, ask = null } = {}) {
  // ⚠️ Le document ENTIER : une projection qui oublie `metadata` fait disparaître
  // la trace du prestataire, et une opération douteuse passe pour « à rendre ».
  const stuck = await runtime.Transaction.find(stuckReservationQuery()).limit(limit).lean();

  const facts = await factsOf(stuck);
  const plan = [];
  for (const tx of stuck) {
    const known = facts.get(String(tx._id));
    const decision = decideStuckReserve(tx, known);
    plan.push({ tx, ...(ask && decision.action === "verify" ? decideStuckReserve(tx, known, await ask(tx)) : decision) });
  }
  return plan;
}

/**
 * Les anomalies d'un contrôle datent de son passage. Chaque réserve bloquée reçoit
 * ici son état d'AUJOURD'HUI (`repair`) : déjà rendue, à rendre, ou pourquoi pas.
 */
async function withLiveRepair(anomalies = []) {
  const ids = anomalies.filter((row) => row.type === "STUCK_RESERVATION").map((row) => String(row.transactionId));
  if (!ids.length) return anomalies;

  const txs = await runtime.Transaction.find({ _id: { $in: ids } }).lean();
  const facts = await factsOf(txs);
  const byId = new Map(txs.map((tx) => [String(tx._id), tx]));

  return anomalies.map((row) => {
    const tx = byId.get(String(row.transactionId));
    if (row.type !== "STUCK_RESERVATION" || !tx) return row;
    const { action, code } = decideStuckReserve(tx, facts.get(String(tx._id)));
    return { ...row, status: tx.status, currency: resolveSourceCurrency(tx) || row.currency, repair: { action, code } };
  });
}

/** La question part AVANT la transaction Mongo : jamais d'appel réseau pendant qu'elle est ouverte. */
async function askIfNeeded(tx, ask = readProviderVerdict) {
  if (!tx || decideStuckReserve(tx, await factsOfOne(tx)).action !== "verify") return null;
  return { submission: submissionOf(tx), verdict: await ask(tx) };
}

/**
 * Rend la réserve d'UNE transaction, relue et rejugée dans la transaction Mongo.
 * Le client est prévenu dans le même mouvement : il avait reçu l'annulation, pas
 * son argent.
 */
async function releaseStuckReserve(transactionId, { now = new Date(), actor = "script", notify = notifyTransactionEvent, ask = readProviderVerdict } = {}) {
  if (!runtime.canUseSharedSession()) {
    throw createError(503, "Aucune transaction Mongo possible sur cette base : rien n'est écrit.");
  }

  const evidence = await askIfNeeded(await runtime.Transaction.findById(transactionId).lean(), ask);

  const session = await runtime.startTxSession();
  try {
    return await runtime.runInTransaction(session, async (active) => {
      const tx = await runtime.Transaction.findById(transactionId).session(active);
      const verdict = evidence?.submission === submissionOf(tx) ? evidence.verdict : null;
      const decision = decideStuckReserve(tx || {}, await factsOfOne(tx, active), verdict);
      if (decision.action !== "release") return { released: false, code: decision.code, reason: decision.reason };

      const outcome = await releaseHeldReserve({ tx, session: active, now });
      tx.metadata = {
        ...(tx.metadata || {}),
        reserveRepair: { at: now.toISOString(), actor, amount: outcome.amount, currency: outcome.currency, proof: decision.reason },
      };
      await tx.save({ session: active });
      await notify(tx, "refunded", active, outcome.currency, { senderOnly: true });

      return { ...outcome, transactionId: String(tx._id), reference: tx.reference || null, sender: tx.sender, mode: tx.mode, provider: tx.provider || "paynoval", proof: decision.reason };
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
    details: { transactionId: outcome.transactionId, reference: outcome.reference, actor, source, proof: outcome.proof },
    transactionId: outcome.transactionId,
  });
}

module.exports = { auditRelease, decideStuckReserve, planStuckReserves, releaseStuckReserve, withLiveRepair };
