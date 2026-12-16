"use strict";

/**
 * Déclarations réglementaires (EFTR à CANAFE) — routes internes, appelées par
 * le backend seul (jeton interne). Le backend authentifie le personnel, vérifie
 * son rôle et transmet l'auteur ; le service applique le quatre-yeux.
 */

const mongoose = require("mongoose");
const { getRegulatoryReportService } = require("../services/regulatory/regulatoryReportService");

const service = () => getRegulatoryReportService();

const reply = (fn) => async (req, res) => {
  if (req.params.id && !mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, code: "INVALID_ID", error: "Identifiant invalide." });
  }
  try {
    const data = await fn(req);
    return res.json({ success: true, ...(data && data.items ? data : { data }) });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({
      success: false,
      code: err.code || "REGULATORY_REPORT_ERROR",
      error: status >= 500 ? "Déclarations momentanément indisponibles." : err.message,
    });
  }
};

exports.list = reply((req) => service().list({ status: req.query.status, page: req.query.page, limit: req.query.limit }));
exports.get = reply((req) => service().get(req.params.id));
exports.prepare = reply((req) =>
  service().prepare(req.params.id, { outcome: req.body?.outcome, note: req.body?.note, actor: req.body?.actor })
);
exports.approve = reply((req) => service().approve(req.params.id, { actor: req.body?.actor }));
exports.reject = reply((req) => service().reject(req.params.id, { actor: req.body?.actor, reason: req.body?.reason }));
exports.submitted = reply((req) =>
  service().markSubmitted(req.params.id, { actor: req.body?.actor, externalReference: req.body?.externalReference })
);
