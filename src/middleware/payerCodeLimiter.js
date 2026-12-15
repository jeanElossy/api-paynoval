"use strict";

/**
 * Plafond des tentatives de CODE DU PAYEUR (2026-12-14).
 *
 * Un code de validation se devine par essais : on borne les tentatives PAR
 * OPÉRATION (et par compte pour un client PayNoval), pas seulement par adresse
 * IP — toutes les requêtes d'invités arrivent de la passerelle, et un compte
 * peut changer d'adresse. Bornes : 5 codes et 3 renvois par opération sur
 * 15 minutes, l'opérateur appliquant en plus les siennes.
 *
 * Magasin partagé et résilient (`services/sharedLimiterStore.js`) : compteurs
 * Redis `rl:tx-core-payer-code:` à TTL, repli mémoire annoncé sans Redis
 * (invariant A.6). Aucune exemption par jeton interne.
 *
 * Journal : le compte ou l'encaissement et le code de refus — jamais le code
 * saisi (règle B.4).
 */

const rateLimit = require("express-rate-limit");

const PAYER_CODE_LIMITS = Object.freeze({
  submit: Object.freeze({ windowMs: 15 * 60 * 1000, max: 5 }),
  resend: Object.freeze({ windowMs: 15 * 60 * 1000, max: 3 }),
});

const RATE_LIMITED_CODE = "PAYER_CODE_RATE_LIMITED";

/** Clé : compte + opération (client), ou encaissement (invité). */
function payerCodeKey(req, kind) {
  const userId = req.user?._id || req.user?.id;
  const reference = String(req.params?.reference || "").trim();
  const transactionId = String(req.body?.transactionId || "").trim();

  if (userId) return `${kind}:u:${String(userId)}:${transactionId || "-"}`;
  if (reference) return `${kind}:c:${reference}`;
  return `${kind}:ip:${req.ip || "inconnu"}`;
}

function createPayerCodeLimiter({ kind, store = undefined, logger = null } = {}) {
  const limits = PAYER_CODE_LIMITS[kind];
  if (!limits) throw new Error(`payerCodeLimiter : type inconnu ${kind}`);
  const log = () => logger || require("../utils/logger");

  return rateLimit({
    windowMs: limits.windowMs,
    max: limits.max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => payerCodeKey(req, kind),
    ...(store ? { store } : {}),
    handler: (req, res) => {
      const seconds = Math.ceil(limits.windowMs / 1000);
      res.setHeader("Retry-After", String(seconds));

      log().warn("[payer-code] plafond de tentatives atteint", {
        userId: String(req.user?._id || req.user?.id || ""),
        collection: String(req.params?.reference || ""),
        kind,
        outcome: RATE_LIMITED_CODE,
      });

      return res.status(429).json({
        success: false,
        status: 429,
        code: RATE_LIMITED_CODE,
        message: "Trop de tentatives. Patientez quelques minutes avant de réessayer.",
        retryAfterSec: seconds,
      });
    },
  });
}

let shared = null;

/** Limiteurs du service, construits au premier usage sur le magasin partagé. */
function payerCodeLimiter(kind) {
  return (req, res, next) => {
    if (!shared) {
      const { createSharedLimiterStore } = require("../services/sharedLimiterStore");
      const { store } = createSharedLimiterStore({ prefix: "rl:tx-core-payer-code:" });
      shared = {
        submit: createPayerCodeLimiter({ kind: "submit", store }),
        resend: createPayerCodeLimiter({ kind: "resend", store }),
      };
    }
    return shared[kind](req, res, next);
  };
}

module.exports = {
  PAYER_CODE_LIMITS,
  RATE_LIMITED_CODE,
  payerCodeKey,
  createPayerCodeLimiter,
  payerCodeLimiter,
};
