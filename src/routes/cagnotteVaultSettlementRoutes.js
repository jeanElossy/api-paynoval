"use strict";

const express = require("express");
const { serviceControlGuard, describeFixed } = require("../middleware/serviceControl");
const { verifyInternalToken } = require("../middleware/verifyInternalToken");
const { body, validationResult } = require("express-validator");
const {
  settleCagnotteVaultWithdrawal,
} = require("../controllers/cagnotteVaultWithdrawalSettlementController");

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
  "/vault-withdrawals/settle",
  verifyInternalToken,

  body("reference")
    .exists()
    .isString()
    .trim()
    .isLength({ min: 8, max: 200 }),

  body("idempotencyKey")
    .exists()
    .isString()
    .trim()
    .isLength({ min: 8, max: 200 }),

  body("userId")
    .exists()
    .isString()
    .trim()
    .notEmpty(),

  body("vaultId")
    .exists()
    .isString()
    .trim()
    .notEmpty(),

  body("cagnotteId")
    .exists()
    .isString()
    .trim()
    .notEmpty(),

  body("mode")
    .exists()
    .isString()
    .trim()
    .isIn(["full", "partial"]),

  body("credit.amount")
    .exists()
    .isFloat({ gt: 0 })
    .toFloat(),

  body("credit.currency")
    .exists()
    .isString()
    .trim()
    .isLength({ min: 3, max: 4 }),

  body("treasuryUserId")
    .optional()
    .isString()
    .trim()
    .notEmpty(),

  body("treasurySystemType")
    .optional()
    .isString()
    .trim()
    .notEmpty(),

  body("treasuryLabel")
    .optional()
    .isString()
    .trim(),

  body("cagnotteName")
    .optional()
    .isString()
    .trim(),

  body("feeDebit.amount")
    .optional()
    .isFloat({ min: 0 })
    .toFloat(),

  body("feeDebit.currency")
    .optional()
    .isString()
    .trim()
    .isLength({ min: 3, max: 4 }),

  body("feeDebit.baseAmount")
    .optional()
    .isFloat({ min: 0 })
    .toFloat(),

  body("feeDebit.baseCurrencyCode")
    .optional()
    .isString()
    .trim()
    .isLength({ min: 3, max: 4 }),

  body("meta")
    .optional()
    .isObject(),

  checkValidation,
  serviceControlGuard({ phase: "initiate", describe: describeFixed(["cagnotte.vault_withdraw"]), label: "cagnotte.vault_withdrawals.settle" }),
  settleCagnotteVaultWithdrawal
);

module.exports = router;