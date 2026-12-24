"use strict";

/**
 * ACTIONS D'ADMINISTRATION RETIRÉES DE CETTE PORTE (2026-12-24).
 *
 * `POST /transactions/{refund,validate,reassign,archive,relaunch}` étaient une
 * SECONDE entrée vers des opérations d'argent, sans la seconde personne, sans
 * motif obligatoire et sans journal d'audit. Aucun client ne les appelait : le
 * back-office passe par le backend principal, qui impose les quatre yeux puis
 * appelle les routes INTERNES de Tx-Core (invariant 12).
 *
 *   rembourser / annuler → `/internal/transactions/:id/cancel-refund`
 *   approuver / refuser  → `/internal/admin/review-cases/:id/decide`
 *   archiver             → `/admin/transactions/:id/archive` (backend, audité)
 *
 * `reassign` et `relaunch` n'ont pas de remplaçant, et c'est voulu : changer le
 * bénéficiaire d'un virement contournait la revue anti-fraude et la question de
 * sécurité, et rien ne traitait une transaction « relancée ». Comme chez Revolut
 * et Wise, on annule et le client refait son virement.
 */

const createError = require("http-errors");

function retired(message) {
  return async (_req, _res, next) => next(createError(410, message, { code: "ADMIN_ACTION_RETIRED" }));
}

const USE_BACK_OFFICE = "Cette action se fait depuis le back-office PayNoval.";
const CANCEL_AND_RESEND = "Action retirée : annulez le virement, puis l'expéditeur le refait.";

module.exports = {
  refundController: retired(USE_BACK_OFFICE),
  validateController: retired(USE_BACK_OFFICE),
  archiveController: retired(USE_BACK_OFFICE),
  reassignController: retired(CANCEL_AND_RESEND),
  relaunchController: retired(CANCEL_AND_RESEND),
};
