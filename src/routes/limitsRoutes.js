"use strict";

/**
 * GET /api/v1/limits — les plafonds du client connecté (2026-10-17).
 * GET /api/v1/limits/operator — montant minimum et maximum d'un opérateur mobile money (2026-12-25).
 */

const express = require("express");
const { sharedRateLimit } = require("../middleware/sharedRateLimit");
const { query } = require("express-validator");

const { protect } = require("../middleware/authMiddleware");
const { MOBILE_MONEY_OPERATORS } = require("../providers/providerSelector");
const requestValidator = require("../middleware/requestValidator");
const { getMyLimits, getOperatorLimits } = require("../controllers/limitsController");

const router = express.Router();

const limiteurLecture = sharedRateLimit({
  prefix: "rl:tx-core-limits:",
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const id = req.user?._id || req.user?.id;
    return id ? `u:${String(id)}` : `ip:${req.ip || "inconnu"}`;
  },
  message: { success: false, code: "RATE_LIMITED", error: "Trop de demandes. Réessayez dans un instant." },
});

router.get(
  "/",
  protect,
  limiteurLecture,
  query("currency").isString().trim().toUpperCase().matches(/^[A-Z]{3}$/).withMessage("Devise ISO 4217 requise."),
  requestValidator,
  getMyLimits
);

router.get(
  "/operator",
  protect,
  limiteurLecture,
  query("operation").isIn(["DEPOSIT", "WITHDRAW", "TRANSFER"]).withMessage("Opération inconnue."),
  query("operator").isString().trim().toLowerCase().isIn(MOBILE_MONEY_OPERATORS).withMessage("Opérateur non servi."),
  query("country").isString().trim().isLength({ min: 2, max: 60 }).withMessage("Pays requis."),
  requestValidator,
  getOperatorLimits
);

module.exports = router;
