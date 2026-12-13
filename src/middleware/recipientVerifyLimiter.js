"use strict";

/**
 * ============================================================================
 * PLAFOND DE VÉRIFICATION DU NOM DU TITULAIRE — PAR COMPTE (2026-12-12)
 * ============================================================================
 *
 * La consultation « numéro → nom » est la seule route qui renseigne sur un
 * TIERS. Sans plafond, un compte pourrait dérouler des plages de numéros et
 * constituer un annuaire. Le nom sort masqué (« AWA K. ») ; ce plafond borne
 * en plus le VOLUME : 20 consultations par heure et par compte — l'ordre de
 * grandeur d'un usage réel (quelques destinataires par jour), loin d'un
 * balayage.
 *
 * ⚠️ AUCUNE EXEMPTION POUR LE JETON INTERNE. Tout le trafic utilisateur de
 * Tx-Core arrive par la passerelle, qui présente ce jeton : l'exempter
 * (comme le fait le limiteur global) reviendrait à ne jamais rien compter.
 * La clé est le COMPTE prouvé (`req.user._id`, posé par `protect`), jamais
 * l'adresse réseau — celle de la passerelle pour tous les clients.
 *
 * Refus : 429 `RECIPIENT_VERIFY_RATE_LIMITED`, avec `Retry-After` et
 * `retryAfterSec`. Un 429 porteur d'un `code` n'ouvre pas le disjoncteur de la
 * passerelle (`isClientQuotaRefusal`) : c'est la limite d'UN client.
 */

const rateLimit = require("express-rate-limit");

const RECIPIENT_VERIFY_LIMIT = Object.freeze({
  windowMs: 60 * 60 * 1000,
  max: 20,
});

const RATE_LIMITED_CODE = "RECIPIENT_VERIFY_RATE_LIMITED";

function recipientVerifyKey(req) {
  const id = req.user?._id || req.user?.id;
  return id ? `u:${String(id)}` : `ip:${req.ip || "inconnu"}`;
}

function retryAfterSeconds(req, windowMs, now = Date.now()) {
  const reset = req.rateLimit?.resetTime ? new Date(req.rateLimit.resetTime).getTime() : NaN;
  const seconds = Number.isFinite(reset) ? Math.ceil((reset - now) / 1000) : Math.ceil(windowMs / 1000);
  return Math.max(1, seconds);
}

/**
 * @param {object} [p]
 * @param {object} [p.store]     magasin (`services/sharedLimiterStore.js`) ; mémoire sinon
 * @param {number} [p.max]
 * @param {number} [p.windowMs]
 * @param {object} [p.logger]
 */
function createRecipientVerifyLimiter({
  store = undefined,
  max = RECIPIENT_VERIFY_LIMIT.max,
  windowMs = RECIPIENT_VERIFY_LIMIT.windowMs,
  logger = null,
} = {}) {
  const log = () => logger || require("../utils/logger");

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: recipientVerifyKey,
    ...(store ? { store } : {}),
    handler: (req, res) => {
      const seconds = retryAfterSeconds(req, windowMs);
      res.setHeader("Retry-After", String(seconds));

      // Le compte et le code, rien d'autre (règle B.4).
      log().warn("[recipient-verify] plafond atteint", {
        userId: String(req.user?._id || req.user?.id || ""),
        outcome: RATE_LIMITED_CODE,
      });

      return res.status(429).json({
        success: false,
        status: 429,
        code: RATE_LIMITED_CODE,
        message: "Trop de vérifications de numéro. Réessayez plus tard.",
        retryAfterSec: seconds,
      });
    },
  });
}

module.exports = {
  RECIPIENT_VERIFY_LIMIT,
  RATE_LIMITED_CODE,
  recipientVerifyKey,
  createRecipientVerifyLimiter,
};
