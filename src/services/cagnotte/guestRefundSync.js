"use strict";

/**
 * REPRISE DES REMBOURSEMENTS D'INVITÉS (2026-12-30).
 *
 * Un versement dont le rappel se perd, ou dont la réponse n'est jamais arrivée,
 * restait ouvert pour toujours : coffre débité, sort inconnu. Il est RELU chez
 * l'opérateur, avec les règles des autres ordres (`monerailsSyncRules`).
 *
 * Différence assumée : jamais de nouvel envoi. Le numéro complet n'est pas
 * enregistré ; un ordre que l'opérateur ne connaît pas est donc annulé, le
 * coffre recrédité, et l'équipe refait une demande.
 */

const logger = require("../../logger");
const { sendMoneyAlert } = require("../../utils/alert");
const { ACTIONS, TIMINGS, decideSyncAction } = require("../monerails/monerailsSyncRules");
const { STATUS, compensate, handleGuestRefundWebhook } = require("./guestRefund");

const PAGE = 100;

function defaultDeps() {
  const { guestRefundDeps } = require("./guestRefundRepo");
  return {
    ...guestRefundDeps(),
    alert: sendMoneyAlert,
    retrieve: (args) => require("../../providers/mobilemoney/monerailsAdapter").retrieve(args),
  };
}

async function syncOne(refund, deps, summary) {
  const { repo } = deps;
  const providerReference = refund.payout?.providerReference || null;
  const now = deps.now().getTime();
  const submittedAt = new Date(refund.payout?.submittedAt || refund.createdAt).getTime();

  const decision = decideSyncAction({
    tx: { providerReference },
    candidate: { kind: "payout", reason: providerReference ? "stale" : "uncertain", submittedAt },
    retrieval: await deps.retrieve(
      providerReference ? { kind: "payout", providerReference } : { kind: "payout", reference: refund.reference }
    ),
    now,
  });

  switch (decision.action) {
    case ACTIONS.SETTLE:
      await handleGuestRefundWebhook(
        {
          reference: refund.reference,
          providerReference: decision.object.id,
          providerStatus: decision.object.canonicalStatus,
          amount: decision.object.amount,
          currency: decision.object.currency,
          amountVerified: true,
        },
        deps
      );
      summary.settled += 1;
      return;

    case ACTIONS.RECORD:
      await repo.setStatus(refund._id, [STATUS.PENDING, STATUS.UNCERTAIN], STATUS.SUBMITTED, {
        "payout.providerReference": decision.object.id,
        "payout.submittedAt": new Date(submittedAt),
      });
      summary.recorded += 1;
      return;

    case ACTIONS.RESUBMIT:
    case ACTIONS.FAIL:
      // Absent chez l'opérateur : on attend 30 minutes avant de le croire.
      if (now - submittedAt < TIMINGS.staleAfterMs) break;
      await compensate(refund, { code: "PAYOUT_NOT_CREATED", message: "Aucun versement chez l'opérateur." }, deps);
      summary.reversed += 1;
      return;

    case ACTIONS.ALERT:
      if (refund.payout?.lastError?.code !== decision.code) {
        void deps.alert({
          type: decision.code,
          reference: refund.reference,
          provider: refund.payout?.provider,
          amount: refund.refundSource?.amount,
          currency: refund.refundSource?.currency,
          consequence: "remboursement d'un invité au sort inconnu : à vérifier chez le prestataire",
        });
      }
      await repo.touch(refund._id, { "payout.lastError": { code: decision.code, message: null } });
      summary.alerts += 1;
      return;

    default:
  }

  await repo.touch(refund._id);
  summary.waiting += 1;
}

async function syncGuestRefundsOnce({ deps = defaultDeps() } = {}) {
  const summary = { settled: 0, recorded: 0, reversed: 0, alerts: 0, waiting: 0, errors: 0 };
  const before = new Date(deps.now().getTime() - TIMINGS.graceMs);

  for (const refund of await deps.repo.findOpenPayouts(before, PAGE)) {
    try {
      await syncOne(refund, deps, summary);
    } catch (err) {
      summary.errors += 1;
      logger.error("[guest-refund-sync] reprise d'un remboursement échouée", {
        reference: refund.reference,
        code: err?.code || null,
        message: err?.message || String(err),
      });
    }
  }

  return summary;
}

module.exports = { syncGuestRefundsOnce };
