"use strict";

/**
 * RENDRE LA RÉSERVE D'UN EXPÉDITEUR — toute la réserve, ou une erreur (2026-12-24).
 *
 * Trois chemins annulent une transaction sans que le client l'ait demandé :
 * l'échéance (`transactionAutoCancelService`), le refus de l'équipe
 * (`risk/reviewDecision`) et le rejet administratif (`handlers/adminActions`).
 * L'échéance rendait « ce qu'elle trouvait » et passait quand même la transaction
 * à `cancelled` ; le rejet administratif ne rendait rien. Dans les deux cas,
 * l'argent restait bloqué derrière une transaction close.
 *
 * Règle B.2 : montant, devise ou expéditeur illisible ⇒ on ARRÊTE. L'appelant
 * n'écrit le statut final que si cette fonction a rendu la main sans lever.
 * À appeler DANS la transaction Mongo qui pose ce statut.
 */
const createError = require("http-errors");

const runtime = require("./runtime");
const { resolveSourceCurrency, resolveGrossSource } = require("./outboundFailureFunds");

async function releaseHeldReserve({ tx, session = null, ledger = runtime, now = new Date() } = {}) {
  if (tx.fundsCaptured || tx.beneficiaryCredited) {
    throw createError(409, "Les fonds ont déjà bougé : cette opération se rembourse, elle ne s'annule pas.", {
      code: "FUNDS_ALREADY_MOVED",
    });
  }
  if (!tx.fundsReserved) return { released: false, reason: "NO_RESERVED_FUNDS" };
  if (tx.reserveReleased) return { released: false, reason: "RESERVE_ALREADY_RELEASED" };

  const currency = resolveSourceCurrency(tx);
  const amount = resolveGrossSource(tx);

  if (!tx.sender || !currency || !Number.isFinite(amount) || amount <= 0) {
    throw createError(409, "Réserve illisible sur la transaction : rien n'est annulé.", {
      code: "RESERVE_UNREADABLE",
    });
  }

  await ledger.releaseSenderReserve({ transaction: tx, senderId: tx.sender, amount, currency, session });

  tx.reserveReleased = true;
  tx.reserveReleasedAt = now;

  return { released: true, reason: "RESERVE_RELEASED", amount, currency };
}

module.exports = { releaseHeldReserve };
