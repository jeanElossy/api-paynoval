"use strict";

/**
 * LIMITEUR DE DÉBIT PARTAGÉ ENTRE LES INSTANCES (2026-12-24)
 *
 * Ces limiteurs comptaient dans la mémoire du processus : avec trois instances,
 * « 10 essais par minute » en valait trente, et un redémarrage remettait tout à
 * zéro. Le compte vit maintenant dans Redis (magasin résilient : si Redis tombe,
 * la mémoire prend le relais, jamais « sans limite »). Pratique de Stripe.
 *
 * Construit au PREMIER appel : le client Redis n'existe pas encore quand les
 * routes se chargent. Un préfixe par limiteur, sinon deux limiteurs
 * partageraient le même compteur.
 */
const rateLimit = require("express-rate-limit");

function sharedRateLimit({ prefix, ...options }) {
  let limiter = null;

  return (req, res, next) => {
    if (!limiter) {
      const { createSharedLimiterStore } = require("../services/sharedLimiterStore");
      limiter = rateLimit({
        ...options,
        store: createSharedLimiterStore({ prefix }).store,
        // Créé à la première requête, à dessein : voir l'en-tête.
        validate: { creationStack: false },
      });
    }
    return limiter(req, res, next);
  };
}

module.exports = { sharedRateLimit };
