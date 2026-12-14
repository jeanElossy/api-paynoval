"use strict";

/**
 * ============================================================================
 * RÈGLEMENT — LE RAPPEL DÉSIGNE-T-IL BIEN CETTE TRANSACTION, POUR CE MONTANT ?
 * ============================================================================
 *
 * Module PUR, appelé par `settleExternalTransaction` juste après la frontière
 * des modes, AVANT toute écriture.
 *
 * Deux contrôles, en fermeture (règle B.2) :
 *
 *   1. RÉFÉRENCE — la transaction est retrouvée par sa référence prestataire OU
 *      par la nôtre. Quand le rappel porte les deux, elles doivent désigner la
 *      MÊME transaction : sinon un rappel valide pour l'une réglerait l'autre.
 *
 *   2. MONTANT — quand l'adaptateur GARANTIT avoir relu le montant chez le
 *      prestataire (`amountVerified`, adaptateur Monerails), ce montant et sa
 *      devise doivent être EXACTEMENT ceux de l'ordre que nous avons envoyé :
 *      montant reçu par le bénéficiaire pour un versement, montant prélevé pour
 *      un encaissement (mêmes champs que `mobilemoneyExecutor`). Un écart n'est
 *      jamais « arrondi » : il arrête le règlement et se signale.
 *
 * Un rappel sans montant vérifié (autres adaptateurs) n'est pas jugé sur le
 * montant : le moteur règle avec les montants de la transaction, comme avant.
 */

const OUTBOUND_FLOWS = new Set(["PAYNOVAL_TO_MOBILEMONEY_PAYOUT", "PAYNOVAL_TO_CARD_PAYOUT"]);
const INBOUND_FLOWS = new Set(["MOBILEMONEY_COLLECTION_TO_PAYNOVAL", "CARD_TOPUP_TO_PAYNOVAL"]);

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(typeof value === "object" && typeof value.toString === "function" ? value.toString() : value);
  return Number.isFinite(n) ? n : null;
}

function upper(value) {
  return String(value || "").trim().toUpperCase();
}

/** Montant et devise de l'ordre envoyé au prestataire pour cette transaction. */
function expectedProviderLeg(tx = {}) {
  if (OUTBOUND_FLOWS.has(tx.flow)) {
    return {
      amount: toNumber(tx.amountTarget ?? tx.localAmount),
      currency: upper(tx.currencyTarget ?? tx.localCurrencySymbol),
    };
  }

  if (INBOUND_FLOWS.has(tx.flow)) {
    return {
      amount: toNumber(tx.amountSource ?? tx.amount),
      currency: upper(tx.currencySource ?? tx.senderCurrencySymbol),
    };
  }

  return null;
}

/**
 * @returns {{ ok: true } | { ok: false, code: string }}
 */
function checkSettlementIdentity(tx = {}, payload = {}) {
  const reference = String(payload.reference || "").trim();

  if (reference && tx.reference && reference !== String(tx.reference)) {
    return { ok: false, code: "SETTLEMENT_REFERENCE_MISMATCH" };
  }

  if (payload.amountVerified !== true) return { ok: true };

  const expected = expectedProviderLeg(tx);

  if (!expected || expected.amount === null || !expected.currency) {
    // Le prestataire dit un montant, et nous ne savons pas lequel nous attendions :
    // on ne règle pas à l'aveugle.
    return { ok: false, code: "SETTLEMENT_EXPECTED_AMOUNT_UNKNOWN" };
  }

  const announced = toNumber(payload.amount);

  if (announced === null || announced !== expected.amount) {
    return { ok: false, code: "SETTLEMENT_AMOUNT_MISMATCH" };
  }

  if (upper(payload.currency) !== expected.currency) {
    return { ok: false, code: "SETTLEMENT_CURRENCY_MISMATCH" };
  }

  return { ok: true };
}

module.exports = { checkSettlementIdentity, expectedProviderLeg };
