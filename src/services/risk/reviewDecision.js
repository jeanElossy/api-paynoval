"use strict";

/**
 * ============================================================================
 * LA DÉCISION DE L'ÉQUIPE AGIT SUR LE VIREMENT (2026-12-24)
 * ============================================================================
 *
 * Défaut fermé : décider d'un dossier ne changeait QUE le dossier. Approuver ne
 * débloquait rien, refuser ne rendait pas l'argent — il restait réservé jusqu'à
 * l'échéance de sept jours, pendant que l'écran disait « traité ».
 *
 * Le dossier et la transaction bougent désormais dans UNE transaction Mongo :
 *   - `approved` : `pending_review → pending`. Le parcours normal reprend là où
 *     il s'était arrêté — confirmation par le destinataire (interne), lien par
 *     SMS (tiers externe) ou envoi au prestataire (retrait vers soi) ;
 *   - `rejected` : la réserve revient ENTIÈRE à l'expéditeur, sans frais, et la
 *     transaction est annulée.
 *
 * ⚠️ Ce module ne déplace pas d'argent lui-même : il appelle le grand livre pour
 * la réserve et le chemin d'exécution unique pour l'envoi (invariants 2 et 12).
 *
 * ⚠️ Le client n'apprend jamais POURQUOI : ni score, ni motif, ni liste. C'est
 * une obligation de lutte anti-blanchiment, et la pratique de Revolut et Wise.
 */
const createError = require("http-errors");

const { assertTransition } = require("../transactionStateMachine");

const OPERATOR_DECISIONS = Object.freeze(["approved", "rejected"]);

/** Un dossier échu reste décidable tant que la transaction attend encore. */
const DECIDABLE_CASE_STATUSES = Object.freeze(["awaiting_customer", "awaiting_operator", "expired"]);

const REJECTED_REASON =
  "Nous n'avons pas pu valider cette opération. Vos fonds sont de nouveau disponibles.";

const OUTBOUND_FLOWS = Object.freeze([
  "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
  "PAYNOVAL_TO_CARD_PAYOUT",
  "PAYNOVAL_TO_INTERAC_PAYOUT",
]);

function defaultDeps() {
  const runtime = require("../transactions/shared/runtime");
  const claims = () => require("../transferClaims/claimService");

  return {
    logger: runtime.logger || console,
    Transaction: runtime.lazyModels(["Transaction"]).Transaction,
    ReviewCase: require("../../models/TransactionReviewCase")(runtime.txConn),
    startTxSession: runtime.startTxSession,
    runInTransaction: runtime.runInTransaction,
    maybeSessionOpts: runtime.maybeSessionOpts,
    logTransaction: runtime.logTransaction,
    releaseHeldReserve: require("../transactions/shared/heldReserve").releaseHeldReserve,
    buildAutoCancelAt: require("../transactions/shared/autoCancelPolicy").buildAutoCancelAt,
    notify: require("../transactions/transactionNotificationService").notifyTransactionEvent,
    publish: require("../events/publisher").publishDomainEvent,
    restorePromotion: require("../promotions/promotionRedemption").restorePromotion,
    observe: (tx, status) => require("../txMetrics").getTxMetrics().observeTransactionDoc(tx, status),
    extendClaim: (args) => claims().extendClaimAfterReview(args),
    sendClaimLink: (args) => claims().sendLinkAfterReview(args),
    submit: (args) => require("../transactions/handlers/submitExternalExecution").submitExternalExecution(args),
  };
}

function sourceCurrencyOf(tx) {
  return String(tx?.senderCurrencySymbol || tx?.currencySource || "").trim().toUpperCase();
}

async function closeCase({ deps, transactionId, decision, operatorId, note, now, sessOpts }) {
  const out = await deps.ReviewCase.updateOne(
    { transactionId, status: { $in: DECIDABLE_CASE_STATUSES } },
    {
      $set: {
        status: decision,
        decidedAt: now,
        decidedBy: operatorId,
        operatorNote: note ? String(note).slice(0, 2000) : null,
      },
    },
    sessOpts
  );

  if (out?.modifiedCount) return;

  // Dossier jamais écrit (mise en revue manuelle ancienne, écriture perdue) : la
  // transaction attend quand même une décision, on ne la laisse pas gelée.
  if (await deps.ReviewCase.exists({ transactionId }).session(sessOpts.session || null)) {
    throw createError(409, "Ce dossier est déjà tranché.", { code: "REVIEW_ALREADY_DECIDED" });
  }
  deps.logger?.warn?.("[review] décision sur une transaction sans dossier", { transactionId });
}

/** Trace sur la transaction : la décision et sa date. L'auteur reste au dossier. */
function reviewTrace(tx, decision, now) {
  return { ...(tx.metadata || {}), review: { decision, decidedAt: now.toISOString() } };
}

async function approve({ deps, tx, now, session, sessOpts }) {
  assertTransition(tx.status, "pending");

  tx.status = "pending";
  tx.metadata = reviewTrace(tx, "approved", now);
  // Le temps de la revue n'est pas pris au destinataire : le délai repart.
  tx.autoCancelAt = deps.buildAutoCancelAt(now);
  tx.autoCancelLockAt = null;
  tx.autoCancelWorkerId = "";

  await tx.save(sessOpts);

  const awaitingClaim = tx.providerStatus === "AWAITING_RECIPIENT_CLAIM";
  if (awaitingClaim) {
    await deps.extendClaim({ transactionId: tx._id, expiresAt: tx.autoCancelAt, session: sessOpts.session || null });
  }

  await deps.notify(tx, "review_approved", session, sourceCurrencyOf(tx));

  const outbound = OUTBOUND_FLOWS.includes(String(tx.flow || ""));
  return { next: awaitingClaim ? "claim_link" : outbound ? "submit" : "await_recipient" };
}

async function reject({ deps, tx, now, session, sessOpts }) {
  assertTransition(tx.status, "cancelled");

  await deps.releaseHeldReserve({ tx, session: sessOpts.session || null, now });

  tx.status = "cancelled";
  tx.cancelledAt = now;
  tx.cancelReason = REJECTED_REASON;
  tx.providerStatus = "REJECTED_BY_REVIEW";
  tx.cancellationFee = 0;
  tx.metadata = reviewTrace(tx, "rejected", now);

  await tx.save(sessOpts);

  // Le destinataire n'a jamais été prévenu de ce virement : il ne l'est pas ici.
  await deps.notify(tx, "cancelled", session, sourceCurrencyOf(tx), { senderOnly: true });

  await deps.publish(
    {
      name: "transaction.cancelled.v1",
      aggregateId: String(tx._id),
      occurredAt: now,
      payload: {
        transactionId: String(tx._id),
        reference: tx.reference || "",
        senderId: String(tx.sender || ""),
        amount: Number(tx.amount ?? 0),
        currency: sourceCurrencyOf(tx),
        reason: "REJECTED_BY_REVIEW",
        cancelledAt: now.toISOString(),
        mode: String(tx.mode || ""),
      },
    },
    session
  );

  return { next: "none", promotion: tx.promotion || null };
}

/** Ce qui part APRÈS le commit : jamais d'appel réseau dans une transaction. */
async function resumeAfterApproval({ deps, tx, next }) {
  const transactionId = String(tx._id);

  try {
    if (next === "claim_link") return { claimLinkSent: (await deps.sendClaimLink({ transactionId }))?.sent === true };
    if (next === "submit") {
      const out = await deps.submit({ req: { headers: {}, body: {}, user: null }, transactionId });
      return { execution: out?.status || null };
    }
  } catch (err) {
    // La décision est acquise : on la rend, et on dit ce qui reste à faire.
    deps.logger?.error?.("[review] suite de l'approbation NON lancée", {
      marqueur: "REVIEW_RESUME_FAILED",
      transactionId,
      etape: next,
      message: err?.message || String(err),
      consequence:
        next === "claim_link"
          ? "le destinataire n'a pas reçu son lien : l'expéditeur peut le renvoyer"
          : "versement approuvé mais pas envoyé : la reprise automatique le reprendra",
    });
    return { resumeFailed: true };
  }

  return {};
}

/**
 * @returns {Promise<{ transactionId, status, decision, ... }>} lève une erreur
 *   HTTP (400, 404, 409) si la décision ne peut pas s'appliquer.
 */
async function decideReview({ transactionId, decision, operatorId, note = null, now = new Date(), deps = defaultDeps() }) {
  const txId = String(transactionId || "").trim();
  const operator = String(operatorId || "").trim();

  if (!/^[a-f0-9]{24}$/i.test(txId)) throw createError(400, "Transaction inconnue.");
  if (!operator) throw createError(400, "Auteur de la décision inconnu.");
  if (!OPERATOR_DECISIONS.includes(decision)) throw createError(400, "Décision inconnue.");

  const session = await deps.startTxSession();
  let outcome;

  try {
    outcome = await deps.runInTransaction(session, async (activeSession) => {
      const sessOpts = deps.maybeSessionOpts(activeSession) || {};
      const tx = await deps.Transaction.findById(txId).session(sessOpts.session || null);

      if (!tx) throw createError(404, "Transaction introuvable.");
      if (tx.status !== "pending_review") {
        throw createError(409, "Cette transaction n'attend plus de décision.", {
          code: "TRANSACTION_NOT_UNDER_REVIEW",
          currentStatus: tx.status,
        });
      }

      await closeCase({ deps, transactionId: txId, decision, operatorId: operator, note, now, sessOpts });

      const act = decision === "approved" ? approve : reject;
      return { tx, ...(await act({ deps, tx, now, session: activeSession, sessOpts })) };
    });
  } finally {
    await session?.endSession?.();
  }

  const { tx, next, promotion } = outcome;

  if (promotion) await deps.restorePromotion(promotion);
  if (decision === "rejected") deps.observe?.(tx, "cancelled");

  Promise.resolve(
    deps.logTransaction({
      userId: String(tx.sender || ""),
      type: decision === "approved" ? "review_approved" : "review_rejected",
      provider: tx.provider || "paynoval",
      amount: Number(tx.amount ?? 0),
      currency: sourceCurrencyOf(tx),
      toEmail: "",
      details: { transactionId: txId, reference: tx.reference || null, flow: tx.flow || null, operatorId: operator },
      transactionId: tx._id,
    })
  ).catch((err) =>
    deps.logger?.error?.("[review] journal d'audit NON écrit", {
      marqueur: "AUDIT_LOG_LOST",
      transactionId: txId,
      message: err?.message || String(err),
    })
  );

  const resumed = next === "none" ? {} : await resumeAfterApproval({ deps, tx, next });

  return { transactionId: txId, reference: tx.reference || null, decision, status: resumed.execution || tx.status, ...resumed };
}

module.exports = { decideReview, DECIDABLE_CASE_STATUSES, REJECTED_REASON };
