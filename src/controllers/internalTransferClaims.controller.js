"use strict";

const { getTxConn } = require("../config/db");
const { listClaimsForStaff } = require("../services/transferClaims/claimStaffList");

/** Transferts par lien, pour l'équipe. Une base illisible répond une erreur, jamais une liste vide. */
exports.list = async (req, res, next) => {
  try {
    const conn = getTxConn();
    const page = await listClaimsForStaff({
      query: req.query,
      Claim: require("../models/TransferClaim")(conn),
      Transaction: require("../models/Transaction")(conn),
    });
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, ...page });
  } catch (err) {
    return next(err);
  }
};

/** `operatorId` : posé par le serveur principal, qui a vérifié le rôle et écrit l'audit. */
exports.resend = async (req, res, next) => {
  try {
    const { resendClaimLinkAsStaff } = require("../services/transferClaims/claimService");
    const data = await resendClaimLinkAsStaff({ transactionId: req.params.transactionId, staffId: req.body?.operatorId });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
};
