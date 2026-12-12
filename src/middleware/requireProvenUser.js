"use strict";

/**
 * ============================================================================
 * IDENTITÉ PROUVÉE PAR LE JETON DE SESSION — PAS SEULEMENT ASSERTÉE
 * ============================================================================
 *
 * `protect` accepte trois formes d'appel (voir `authMiddleware.js`) :
 *   1. JWT de l'utilisateur (+ éventuel jeton de service) → identité PROUVÉE ;
 *   2. jeton de service + `x-user-id`                     → identité ASSERTÉE ;
 *   3. jeton de service seul                              → aucun utilisateur.
 *
 * Certaines routes ne valent que pour un utilisateur qui a lui-même présenté
 * sa session. La vérification du nom du titulaire d'un numéro (2026-12-12)
 * en fait partie : avec une identité seulement assertée, un porteur du jeton
 * de service pourrait consulter des noms AU NOM de n'importe quel compte —
 * et contourner ainsi le plafond par compte en changeant d'identifiant.
 *
 * Refus : 401 `USER_TOKEN_REQUIRED`.
 */

const createError = require("http-errors");

module.exports = function requireProvenUser(req, _res, next) {
  const userId = req.user?._id || req.user?.id;

  if (!userId || req.auth?.assertedIdentity === true) {
    return next(
      createError(401, "Session utilisateur requise.", { code: "USER_TOKEN_REQUIRED" })
    );
  }

  return next();
};
