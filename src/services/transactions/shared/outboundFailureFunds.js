"use strict";

/**
 * ============================================================================
 * RENDRE LES FONDS D'UN ENVOI SORTANT QUI ÉCHOUE — UNE SEULE IMPLÉMENTATION
 * ============================================================================
 *
 * 2026-12-12. Le rappel « échec » du prestataire (`externalSettlementController
 * #settleFailureWebhook`) rendait les fonds de l'expéditeur : remboursement
 * s'ils avaient été prélevés, libération de la réserve sinon. Mais un REFUS du
 * prestataire DÈS LA SOUMISSION (`submitExternalExecution`, `ok: false`)
 * passait la transaction à `failed` SANS rien rendre : fonds bloqués dans la
 * réserve de l'expéditeur, en silence — la réconciliation excluait `failed`
 * de sa recherche de réserves bloquées.
 *
 * Les deux chemins appellent désormais CETTE fonction : une seconde façon de
 * rendre l'argent serait une seconde façon de se tromper (même règle que le
 * moteur de règlement unique). Échec en fermeture (règle B.2) : devise ou
 * montant illisible ⇒ 409, rien n'est rendu au hasard.
 *
 * ⚠️ À appeler DANS la transaction Mongo qui enregistre le statut `failed`.
 * L'appelant qui peut REJOUER le contenu de la transaction remet les drapeaux
 * d'origine avant chaque passage (voir `submitExternalExecution`).
 */
const createError = require("http-errors");

const runtime = require("./runtime");
const { round2, toFloat } = require("./helpers");
const { isOutboundExternalFlow } = require("../handlers/flowHelpers");

function resolveSourceCurrency(tx) {
  return String(tx?.senderCurrencySymbol || tx?.currencySource || tx?.money?.source?.currency || "")
    .trim()
    .toUpperCase();
}

function resolveGrossSource(tx) {
  return round2(toFloat(tx?.money?.source?.amount ?? tx?.amountSource ?? tx?.amount ?? 0));
}

/**
 * @returns {Promise<{ returned: boolean, kind?: "refund" | "release", reason?: string }>}
 */
async function returnOutboundFundsOnFailure({ tx, session = null, ledger = runtime } = {}) {
  if (!isOutboundExternalFlow(tx?.flow)) return { returned: false, reason: "NOT_OUTBOUND" };

  const currency = resolveSourceCurrency(tx);
  const amount = resolveGrossSource(tx);

  if (!currency) throw createError(409, "Devise source introuvable sur la transaction");
  if (!Number.isFinite(amount) || amount <= 0) throw createError(409, "Montant source invalide");

  if (tx.fundsCaptured) {
    await ledger.refundSenderFunds({ transaction: tx, senderId: tx.sender, amount, currency, session });
    tx.reversedAt = new Date();
    return { returned: true, kind: "refund" };
  }

  if (tx.fundsReserved && !tx.reserveReleased) {
    await ledger.releaseSenderReserve({ transaction: tx, senderId: tx.sender, amount, currency, session });
    tx.reserveReleased = true;
    tx.reserveReleasedAt = new Date();
    return { returned: true, kind: "release" };
  }

  return { returned: false, reason: "NOTHING_HELD" };
}

module.exports = { returnOutboundFundsOnFailure, resolveSourceCurrency, resolveGrossSource };
