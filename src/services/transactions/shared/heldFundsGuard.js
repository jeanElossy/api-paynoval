"use strict";

/**
 * AUCUNE TRANSACTION NE SE FERME EN GARDANT L'ARGENT DU CLIENT (2026-12-25).
 *
 * Constaté : des envois annulés à l'échéance, client prévenu, argent toujours
 * réservé. Chaque chemin d'annulation est corrigé, mais un chemin futur pourrait
 * refaire la faute : le modèle refuse donc d'enregistrer l'état fautif, d'où
 * qu'il vienne. L'opération reste ouverte et l'erreur se voit.
 *
 * Exception : une transaction DÉJÀ close (les anciennes) reste modifiable, sinon
 * on ne pourrait plus la réparer. Seul le passage à un état clos est jugé.
 */

const CLOSED_STATUSES = Object.freeze(["failed", "cancelled", "refunded"]);

/** PURE. Vrai si cet état laisserait de l'argent réservé derrière une transaction close. */
function holdsFundsWhileClosed(tx = {}) {
  return (
    CLOSED_STATUSES.includes(tx.status) &&
    Boolean(tx.fundsReserved) &&
    !tx.fundsCaptured &&
    !tx.reserveReleased
  );
}

/** À brancher en `pre("save")`. Lève avant toute écriture. */
function refuseClosingWithHeldFunds(doc) {
  if (!doc.isModified("status") || !holdsFundsWhileClosed(doc)) return;

  const err = new Error(
    `Transaction ${doc.reference || doc._id} : passage à « ${doc.status} » refusé, l'argent réservé n'a pas été rendu.`
  );
  err.status = 409;
  err.code = "FUNDS_STILL_HELD";
  throw err;
}

module.exports = { CLOSED_STATUSES, holdsFundsWhileClosed, refuseClosingWithHeldFunds };
