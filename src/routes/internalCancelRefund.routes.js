"use strict";

const express = require("express");

const { adminCancelRefundController } = require("../controllers/adminCancelRefund.controller");
const { verifyInternalToken } = require("../middleware/verifyInternalToken");

const router = express.Router();

/** POST /api/v1/internal/transactions/:transactionId/cancel-refund — appelé par le backend seul. */
router.post(
  "/internal/transactions/:transactionId/cancel-refund",
  verifyInternalToken,
  adminCancelRefundController
);

module.exports = router;
