// File: src/routes/internalPaymentsRoutes.js
"use strict";

const express = require("express");
const { sharedRateLimit } = require("../middleware/sharedRateLimit");

const requireInternalAuth = require("../middleware/internalAuth");
const { refuseInternalPayment } = require("../controllers/internalPaymentsController");

const router = express.Router();

router.use(
  sharedRateLimit({
    prefix: "rl:tx-core-internal-payments:",
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      status: 429,
      message: "Trop de requêtes internes, merci de réessayer plus tard.",
    },
  })
);

/**
 * `requireInternalAuth` est une FABRIQUE : elle s'appelle. Montée sans
 * parenthèses, elle laissait toute requête pendre sans jamais contrôler le
 * jeton (corrigé le 2026-08-28, gardé par `test/middlewareFactoryMount.test.js`).
 */
router.use(requireInternalAuth("principal"));

/** Route retirée : elle refuse et laisse une trace (voir le contrôleur). */
router.post("/", refuseInternalPayment);

module.exports = router;
