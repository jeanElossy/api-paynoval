"use strict";

/**
 * LE PRESTATAIRE CONTREDIT UNE TRANSACTION DÉJÀ CLOSE (2026-12-24).
 *
 * Un succès reçu sur une transaction annulée, échouée ou expirée était répondu
 * « ignoré », sans trace ni alerte : le client avait payé (ou le bénéficiaire
 * été payé) et personne ne l'apprenait avant une réclamation.
 *
 * On ne corrige rien seul — l'argent a déjà été rendu ou redépensé, et décider
 * demande de lire la chronologie. On ENREGISTRE l'écart sur la transaction et on
 * ALERTE. Pur : la décision se teste sans base.
 */

const CONFLICTS = Object.freeze({
  SUCCESS_AFTER_CLOSE: "SUCCESS_AFTER_CLOSE",
  FAILURE_AFTER_SUCCESS: "FAILURE_AFTER_SUCCESS",
});

const CONSEQUENCES = Object.freeze({
  SUCCESS_AFTER_CLOSE:
    "le prestataire a exécuté une opération que nous avons close : dépôt payé non crédité, ou versement payé dont les fonds ont été rendus",
  FAILURE_AFTER_SUCCESS:
    "le prestataire annonce l'échec d'une opération que nous avons réglée : argent livré sans contrepartie",
});

const REFUNDED = new Set(["refunded", "reversed"]);

/** @returns {string|null} le conflit, ou `null` si le rappel ne contredit rien. */
function lateVerdictConflict(tx = {}, mapped) {
  const status = String(tx.status || "").trim().toLowerCase();
  if (REFUNDED.has(status)) return null;

  const paid = status === "confirmed" || tx.fundsCaptured === true || tx.beneficiaryCredited === true;

  if (mapped === "SUCCESS" && !paid) return CONFLICTS.SUCCESS_AFTER_CLOSE;
  if (mapped === "FAILED" && paid) return CONFLICTS.FAILURE_AFTER_SUCCESS;
  return null;
}

/** Trace posée sur la transaction : le fait, jamais le corps du rappel. */
function conflictTrace({ conflict, payload = {}, now = new Date() }) {
  return {
    type: conflict,
    at: now.toISOString(),
    eventId: payload.eventId || null,
    providerReference: payload.providerReference || null,
    resolved: false,
  };
}

module.exports = { CONFLICTS, CONSEQUENCES, lateVerdictConflict, conflictTrace };
