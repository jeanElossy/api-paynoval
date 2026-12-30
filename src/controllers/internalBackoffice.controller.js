"use strict";

/** Lectures demandées par le back-office : essai de réglage, extrait comptable, parcours client. */
const mongoose = require("mongoose");

const txModel = (name) => require(`../models/${name}`)(require("../config/db").getTxConn());

const answer = (run) => async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: await run(req) });
  } catch (err) {
    if (err?.code && err?.status && err.status < 500) return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    return next(err);
  }
};

exports.testRiskPolicy = answer((req) => {
  const { review, weights, days } = req.body || {};
  return require("../services/risk/policyReplay").testRiskPolicy({ review, weights, days });
});

exports.ledgerExport = answer((req) =>
  require("../services/ledger/ledgerExport").readLedgerExport({ LedgerEntry: txModel("LedgerEntry"), from: req.query.from, to: req.query.to })
);

exports.transferActivity = answer((req) => {
  const { MAX_USERS, readTransferActivity } = require("../services/transferActivity");
  const ids = Array.isArray(req.body?.userIds) ? [...new Set(req.body.userIds.map(String))] : [];
  if (!ids.length || ids.length > MAX_USERS || !ids.every((id) => /^[a-f0-9]{24}$/i.test(id))) {
    throw Object.assign(new Error("Liste de clients invalide."), { status: 400, code: "USER_IDS_INVALID" });
  }
  return readTransferActivity({ Transaction: txModel("Transaction"), userIds: ids.map((id) => new mongoose.Types.ObjectId(id)) });
});
