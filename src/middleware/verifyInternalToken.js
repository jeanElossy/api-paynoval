"use strict";

/**
 * « CE JETON DE SERVICE EST-IL VALIDE ? » — UNE SEULE RÉPONSE (2026-12-24)
 *
 * Sept routes portaient leur copie, avec trois listes de variables différentes.
 * Celle du remboursement par l'équipe ignorait `INTERNAL_TOKEN` : si c'était la
 * seule variable posée, chaque remboursement rendait 500. Constaté au banc.
 *
 * Aucun jeton configuré ⇒ 500 et rien ne passe (échec en fermeture).
 */
const logger = require("../utils/logger");
const {
  NOMS_JETON_INTERNE,
  expectedInternalTokens,
  extractInternalToken,
  matchesAnyToken,
} = require("../utils/internalTokens");

function presentedToken(req) {
  return (
    extractInternalToken(req) ||
    String(req.headers["x-paynoval-internal-token"] || "").trim() ||
    // Certains appels du backend l'envoient ainsi.
    String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim()
  );
}

function verifyInternalToken(req, res, next) {
  const expected = expectedInternalTokens();

  if (!expected.length) {
    logger.error(`[internal] aucun jeton configuré (${NOMS_JETON_INTERNE.join(", ")}) : appels de service refusés`);
    return res.status(500).json({ success: false, error: "Jeton de service non configuré." });
  }

  if (!matchesAnyToken(presentedToken(req), expected)) {
    return res.status(401).json({ success: false, error: "Non autorisé." });
  }

  return next();
}

module.exports = { verifyInternalToken };
