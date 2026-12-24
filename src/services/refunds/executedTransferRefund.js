"use strict";

/**
 * REMBOURSER UN VIREMENT INTERNE DÉJÀ EXÉCUTÉ (2026-12-24).
 *
 * Trois mouvements exactement inverses de la confirmation, dans UNE transaction
 * Mongo : le destinataire rend ce qu'il a reçu, la trésorerie rend les frais et
 * la marge de change, l'expéditeur récupère tout ce qu'il avait payé. L'ancien
 * remboursement oubliait la trésorerie : PayNoval gardait des frais sur un
 * virement annulé, et la compensation restait à découvert d'autant.
 *
 * Tout ou rien, comme un virement renvoyé chez Revolut ou Wise : pas de
 * remboursement partiel entre particuliers. Un destinataire qui n'a plus les
 * fonds fait ÉCHOUER l'opération — PayNoval n'avance pas l'argent.
 */

const createError = require("http-errors");

const { canTransition } = require("../transactionStateMachine");

const INTERNAL_FLOW = "PAYNOVAL_INTERNAL_TRANSFER";
const REFUND_REASON_FOR_CUSTOMER = "Virement remboursé par le support PayNoval.";

/** Un virement interne réglé : le seul cas où PayNoval détient encore l'argent. */
function isRefundableTransfer(tx = {}) {
  return (
    tx.flow === INTERNAL_FLOW &&
    canTransition(tx.status, "refunded") &&
    tx.fundsCaptured === true &&
    tx.beneficiaryCredited === true
  );
}

function money(value, currency, label) {
  const amount = Number(value?.toString?.() ?? value);
  const code = String(currency || "").trim().toUpperCase();
  if (!Number.isFinite(amount) || amount <= 0 || !code) {
    throw createError(409, `${label} illisible sur la transaction : rien n'est remboursé.`, { code: "REFUND_UNREADABLE" });
  }
  return { amount, currency: code };
}

/**
 * À appeler DANS la transaction Mongo de la demande de remboursement.
 * @param {object} p.refundRequestId identité du remboursement : clé de
 *   déduplication au grand livre, un même remboursement ne passe pas deux fois.
 */
async function refundExecutedTransfer({ tx, refundRequestId, reason, session = null, now = new Date(), deps }) {
  if (!isRefundableTransfer(tx)) {
    throw createError(409, "Cette transaction ne peut pas être remboursée.", { code: "NOT_REFUNDABLE" });
  }

  const received = money(tx.localAmount, tx.localCurrencySymbol, "Montant reçu");
  const paid = money(tx.amount, tx.senderCurrencySymbol, "Montant payé");

  try {
    await deps.debitReceiverFunds({ transaction: tx, receiverId: tx.receiver, ...received, session });
  } catch (err) {
    if (err?.code !== "INSUFFICIENT_FUNDS") throw err;
    throw createError(409, "Le destinataire n'a plus les fonds : remboursement impossible pour l'instant.", {
      code: "RECIPIENT_FUNDS_UNAVAILABLE",
    });
  }

  const revenue = await deps.reverseTreasuryRevenue({ transaction: tx, session });
  await deps.refundSenderFunds({ transaction: tx, senderId: tx.sender, ...paid, refundId: refundRequestId, session });

  tx.status = "refunded";
  tx.refundedAt = now;
  tx.reversedAt = now;
  tx.refundReason = REFUND_REASON_FOR_CUSTOMER;
  tx.providerStatus = "REFUNDED";
  tx.metadata = {
    ...(tx.metadata || {}),
    refund: { refundRequestId: String(refundRequestId || ""), reason, at: now.toISOString() },
  };
  await tx.save(session ? { session } : {});

  await deps.publishDomainEvent(
    {
      name: "transaction.refunded.v1",
      aggregateId: String(tx._id),
      occurredAt: now,
      payload: {
        transactionId: String(tx._id),
        reference: tx.reference || "",
        senderId: String(tx.sender || ""),
        receiverId: String(tx.receiver || ""),
        amount: paid.amount,
        currency: paid.currency,
        refundedAt: now.toISOString(),
        mode: String(tx.mode || ""),
      },
    },
    session
  );

  /**
   * PARRAINAGE : une transaction remboursée ne compte plus comme activité, le
   * bonus qu'elle avait ouvert n'est plus dû. Dans la même transaction, sans
   * `catch` : un événement impossible à écrire annule le remboursement.
   */
  const refereeId = String(tx.userId || tx.sender || "").trim();
  if (refereeId && deps.isReferralEligibleMode(tx.mode)) {
    await deps.publishDomainEvent(
      {
        name: "referral.activity.reversed.v1",
        aggregateId: String(tx._id),
        occurredAt: now,
        payload: {
          refereeId,
          reversedTxId: String(tx._id),
          reference: String(tx.reference || ""),
          flow: String(tx.flow || ""),
          reversedAt: now.toISOString(),
          correlationId: `referral-reversal-${String(tx._id)}`,
        },
      },
      session
    );
  }

  await deps.notifyTransactionEvent(tx, "refunded", session, paid.currency);

  return { refunded: paid, takenBack: received, revenueReversed: revenue };
}

module.exports = { isRefundableTransfer, refundExecutedTransfer, REFUND_REASON_FOR_CUSTOMER };
