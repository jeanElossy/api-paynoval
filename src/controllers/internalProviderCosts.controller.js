"use strict";

const logger = require("../logger");
const { readProviderBalance } = require("../services/providerCosts/providerBalance");
const { readProviderMargin } = require("../services/providerCosts/providerMargin");

/** Une lecture impossible répond 503 : un total faux ou vide serait cru. */
const answer = (read, code) => async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: await read(req) });
  } catch (err) {
    logger.error("[provider-costs] lecture impossible", { code, message: err?.message || String(err) });
    return res.status(503).json({ success: false, code, error: "Lecture temporairement impossible." });
  }
};

exports.getProviderBalance = answer(() => readProviderBalance(), "PROVIDER_BALANCE_UNAVAILABLE");
exports.getProviderMargin = answer((req) => readProviderMargin({ window: req.query.window }), "PROVIDER_MARGIN_UNAVAILABLE");
