"use strict";

const { getSafeguardingService } = require("../services/safeguarding/safeguardingService");

const OBJECT_ID = /^[a-f0-9]{24}$/i;

/** Un refus métier porte son code ; une panne part au gestionnaire d'erreurs, sans détail. */
const answer = (run, status = 200) => async (req, res, next) => {
  try {
    if (req.params.id && !OBJECT_ID.test(req.params.id)) {
      return res.status(400).json({ success: false, code: "ID_INVALID", error: "Identifiant invalide." });
    }
    res.set("Cache-Control", "no-store");
    return res.status(status).json({ success: true, data: await run(getSafeguardingService(), req) });
  } catch (err) {
    if (err?.code && err?.status && err.status < 500) return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    return next(err);
  }
};
const pick = (allowed, value) => {
  if (allowed.includes(value)) return value;
  throw Object.assign(new Error("Décision inconnue."), { status: 404, code: "DECISION_UNKNOWN" });
};

exports.overview = answer((service) => service.overview());
exports.runDaily = answer((service) => service.runDaily());
exports.proposeAccount = answer((service, req) => service.proposeAccount(req.body || {}), 201);
exports.decideAccount = answer((service, req) =>
  service.decideAccount({ id: req.params.id, decision: pick(["approve", "reject", "close"], req.params.decision), reason: req.body?.reason, actor: req.body?.actor })
);
exports.enterStatement = answer((service, req) => {
  if (!OBJECT_ID.test(String(req.body?.accountId))) throw Object.assign(new Error("Compte invalide."), { status: 400, code: "ID_INVALID" });
  return service.enterStatement(req.body);
}, 201);
exports.decideStatement = answer((service, req) =>
  service.decideStatement({ id: req.params.id, decision: pick(["confirm", "reject"], req.params.decision), reason: req.body?.reason, actor: req.body?.actor })
);
exports.explainGap = answer((service, req) => service.explainGap(req.body || {}), 201);
