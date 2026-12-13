"use strict";

/**
 * `POST /api/v1/payout-recipients/verify` (2026-12-12). Contrôleur mince :
 * tout est dans `services/payoutRecipients/`.
 *
 * `Cache-Control: no-store` : la réponse porte un nom, même masqué.
 */

const asyncHandler = require("express-async-handler");
const { verifyPayoutRecipient } = require("../services/payoutRecipients/recipientVerificationService");

const verify = asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const out = await verifyPayoutRecipient({ user: req.user, body: req.body, withTicket: true });
  res.status(200).json({ success: true, ...out });
});

module.exports = { verify };
