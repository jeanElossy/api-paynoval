"use strict";

/**
 * ============================================================================
 * VÉRIFICATION DU NOM DU TITULAIRE AVANT L'ENVOI — SERVICE (2026-12-12)
 * ============================================================================
 *
 * `POST /api/v1/payout-recipients/verify` : l'expéditeur saisit le numéro du
 * destinataire d'un transfert vers un mobile money ; on lui montre, masqué,
 * le nom que l'opérateur associe à ce numéro. Rien d'autre ne change : le
 * lien de réclamation (code SMS + réponse) reste la règle, aucun argent ne
 * bouge ici, aucune écriture en base.
 *
 * Le MODE vient du compte, relu dans la base Users par `protect`
 * (`req.user.mode`, `utils/accountMode.js`) : un compte de simulation reçoit
 * le nom fictif de l'opérateur de simulation, un compte live interroge le
 * vrai opérateur — c'est `providerSelector.lookupAccountName` qui aiguille.
 *
 * Journal : l'identifiant du compte et le code de résultat, RIEN d'autre —
 * ni numéro, ni nom, ni opérateur (règle B.4, contre l'énumération).
 */

const { requireMode } = require("../../utils/accountMode");
const rules = require("./recipientNameRules");

function defaultLookup(args) {
  return require("../../providers/providerSelector").lookupAccountName(args);
}

/**
 * @param {object}   p
 * @param {object}   p.user     `req.user` (identité PROUVÉE, mode lu en base)
 * @param {object}   p.body     `{ rail, provider, phone }`
 * @param {Function} [p.lookup] injection (tests)
 * @param {object}   [p.logger] injection (tests)
 * @param {string}   [p.context] origine de la consultation, journalisée
 *                   (`"initiate"` : contrôle de l'initiation d'un transfert,
 *                   `recipientAccountGate.js`) ; absente pour la route
 * @returns {Promise<{ verified: true, holderNameMasked: string } | { verified: false, reason: string }>}
 */
async function verifyPayoutRecipient({ user, body, lookup = defaultLookup, logger = null, context = null }) {
  const log = logger || require("../../utils/logger");
  const userId = String(user?._id || user?.id || "");

  const input = rules.normalizeVerifyInput(body);
  const mode = requireMode(user?.mode, "vérification du nom du titulaire");

  /**
   * Une panne (base du scénario de simulation, adaptateur qui lève) n'est PAS
   * déguisée en réponse d'opérateur : elle remonte au gestionnaire d'erreurs
   * (5xx) — règle B.1. Le client la traite comme « nom non vérifiable ».
   */
  const result = await lookup({
    rail: input.rail,
    provider: input.provider,
    mode,
    phoneE164: input.phoneE164,
    userId,
  });

  const response = rules.toVerifyResponse(result);

  log.info("[recipient-verify] consultation", {
    userId,
    outcome: rules.outcomeCode(response),
    ...(context ? { context: String(context) } : {}),
  });

  return response;
}

module.exports = { verifyPayoutRecipient };
