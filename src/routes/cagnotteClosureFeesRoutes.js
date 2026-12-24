"use strict";

const express = require("express");
const { serviceControlGuard, describeFixed } = require("../middleware/serviceControl");
const { verifyInternalToken } = require("../middleware/verifyInternalToken");
const { body, validationResult } = require("express-validator");
const {
  settleCagnotteClosureFees,
} = require("../controllers/cagnotteClosureFeesSettlementController");

const router = express.Router();

function checkValidation(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      errors: errors.array(),
    });
  }
  return next();
}

router.post(
  "/closure-fees/settle",
  verifyInternalToken,

  body("reference").exists().isString().trim().isLength({ min: 8, max: 200 }),
  body("idempotencyKey").exists().isString().trim().isLength({ min: 8, max: 200 }),

  body("cagnotteId").exists().isString().trim().notEmpty(),
  body("vaultId").exists().isString().trim().notEmpty(),
  body("initiatedByUserId").exists().isString().trim().notEmpty(),

  /**
   * Plus aucun montant accepté : Tx-Core calcule les frais de clôture sur la
   * position du coffre (règle `CAGNOTTE_CLOSURE`). Un `feeCredit` envoyé par
   * un appelant resté en ancienne version est refusé en 410 par le contrôleur,
   * pas ignoré en silence.
   */
  body("cagnotteName").optional().isString().trim().isLength({ max: 120 }),

  checkValidation,
  serviceControlGuard({ phase: "initiate", describe: describeFixed(["cagnotte.close"], { userField: "initiatedByUserId" }), label: "cagnotte.closure_fees.settle" }),
  settleCagnotteClosureFees
);

module.exports = router;