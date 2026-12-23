"use strict";

/**
 * Cycle d'une déclaration réglementaire (EFTR à CANAFE) — quatre-yeux.
 *
 * Chaque transition est une mise à jour CONDITIONNÉE à l'état attendu (et, pour
 * l'approbation, à un préparateur différent) : deux personnes qui agissent en
 * même temps n'obtiennent qu'une transition ; l'autre reçoit 409.
 *
 * Le personnel est authentifié et son rôle vérifié par le backend (seul
 * frontal du back-office, `restrictToRoles("compliance", "superadmin")` + code
 * 2FA récent pour approuver) ; il transmet l'auteur, qui est vérifié ici et
 * inscrit dans `history`. Rien n'est transmis à CANAFE d'ici : une personne
 * dépose la déclaration sur le portail officiel, puis inscrit sa référence.
 */

const { requesterInfoGaps } = require("./eftrRules");

const ALLOWED_ROLES = Object.freeze(["compliance", "superadmin"]);
const OUTCOMES = Object.freeze(["report", "not_required"]);

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.code = code;
  return err;
}

function assertActor(actor) {
  const staffId = String(actor?.staffId || "").trim();
  const role = String(actor?.role || "").trim().toLowerCase();
  if (!staffId) throw httpError(401, "ACTOR_REQUIRED", "Auteur inconnu.");
  if (!ALLOWED_ROLES.includes(role)) throw httpError(403, "FORBIDDEN", "Rôle insuffisant pour les déclarations réglementaires.");
  return { staffId, email: String(actor.email || "").trim(), role, at: new Date() };
}

const text = (value, max) => String(value || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);

function publicReport(doc, extra = {}) {
  if (!doc) return null;
  const total = doc.totalCad != null ? Number(doc.totalCad.toString()) : null;
  return {
    id: String(doc._id),
    regulator: doc.regulator,
    kind: doc.kind,
    direction: doc.direction,
    grouping: doc.grouping,
    subjectUserId: String(doc.subjectUserId),
    transactionIds: (doc.transactionIds || []).map(String),
    references: doc.references || [],
    totalCad: total,
    thresholdCad: doc.thresholdCad,
    windowStart: doc.windowStart,
    windowEnd: doc.windowEnd,
    triggeredAt: doc.triggeredAt,
    dueAt: doc.dueAt,
    detectedAt: doc.detectedAt,
    status: doc.status,
    outcome: doc.outcome || null,
    preparedBy: doc.preparedBy || null,
    preparationNote: doc.preparationNote || null,
    approvedBy: doc.approvedBy || null,
    submittedBy: doc.submittedBy || null,
    submittedAt: doc.submittedAt || null,
    externalReference: doc.externalReference || null,
    history: doc.history || [],
    ...extra,
  };
}

function createRegulatoryReportService({ getModel, getUserModel, now = () => Date.now() }) {
  const Model = () => getModel();

  async function list({ status, page = 1, limit = 25 } = {}) {
    const filter = {};
    if (status) {
      if (status === "open") filter.status = { $in: ["pending", "prepared", "approved"] };
      else filter.status = String(status);
    }
    const p = Math.max(parseInt(page, 10) || 1, 1);
    const l = Math.min(Math.max(parseInt(limit, 10) || 25, 1), 100);
    const [items, total, overdue] = await Promise.all([
      Model().find(filter).sort({ dueAt: 1 }).skip((p - 1) * l).limit(l).lean(),
      Model().countDocuments(filter),
      Model().countDocuments({ status: { $in: ["pending", "prepared", "approved"] }, dueAt: { $lt: new Date(now()) } }),
    ]);
    return { items: items.map((d) => publicReport(d)), total, overdue, page: p, limit: l };
  }

  async function get(id) {
    const doc = await Model().findById(id).lean();
    if (!doc) throw httpError(404, "REPORT_NOT_FOUND", "Déclaration introuvable.");
    // Règle du voyage : on dit ce qui MANQUE au profil, jamais les valeurs.
    let requesterGaps = null;
    try {
      const user = await getUserModel()
        .findById(doc.subjectUserId)
        .select("fullName firstName lastName address dateOfBirth occupation")
        .lean();
      requesterGaps = user ? requesterInfoGaps(user) : ["profile"];
    } catch {
      requesterGaps = ["unreadable"];
    }
    return publicReport(doc, { requesterGaps });
  }

  async function transition(id, from, set, entry, extraFilter = {}) {
    const doc = await Model().findOneAndUpdate(
      { _id: id, status: { $in: from }, ...extraFilter },
      { $set: set, $push: { history: entry } },
      { returnDocument: "after" }
    ).lean();
    if (doc) return publicReport(doc);
    const exists = await Model().exists({ _id: id });
    if (!exists) throw httpError(404, "REPORT_NOT_FOUND", "Déclaration introuvable.");
    throw httpError(409, "REPORT_STATE_CONFLICT", "Cette déclaration n'est plus dans l'état attendu.");
  }

  async function prepare(id, { outcome, note, actor }) {
    const a = assertActor(actor);
    if (!OUTCOMES.includes(outcome)) throw httpError(400, "OUTCOME_INVALID", "Conclusion inconnue.");
    const motif = text(note, 2000);
    // Conclure « non requise » sur une obligation détectée exige un motif développé.
    if (outcome === "not_required" && motif.length < 30) {
      throw httpError(400, "REASON_REQUIRED", "Expliquez en 30 caractères au moins pourquoi aucune déclaration n'est due.");
    }
    return transition(
      id,
      ["pending"],
      { status: "prepared", outcome, preparedBy: a, preparationNote: motif || null, approvedBy: null },
      { action: `prepared:${outcome}`, actor: a, note: motif || null, at: a.at }
    );
  }

  async function approve(id, { actor }) {
    const a = assertActor(actor);
    const current = await Model().findById(id).select("outcome status preparedBy").lean();
    if (!current) throw httpError(404, "REPORT_NOT_FOUND", "Déclaration introuvable.");
    if (String(current.preparedBy?.staffId || "") === a.staffId) {
      throw httpError(409, "FOUR_EYES_REQUIRED", "La validation doit venir d'une autre personne que la préparation.");
    }
    const next = current.outcome === "not_required" ? "not_required" : "approved";
    return transition(
      id,
      ["prepared"],
      { status: next, approvedBy: a },
      { action: next === "not_required" ? "approved:not_required" : "approved:report", actor: a, note: null, at: a.at },
      { "preparedBy.staffId": { $ne: a.staffId }, outcome: current.outcome }
    );
  }

  async function reject(id, { actor, reason }) {
    const a = assertActor(actor);
    const motif = text(reason, 2000);
    if (motif.length < 10) throw httpError(400, "REASON_REQUIRED", "Motif de 10 caractères minimum.");
    return transition(
      id,
      ["prepared"],
      { status: "pending", outcome: null, approvedBy: null },
      { action: "rejected", actor: a, note: motif, at: a.at },
      { "preparedBy.staffId": { $ne: a.staffId } }
    );
  }

  async function markSubmitted(id, { actor, externalReference }) {
    const a = assertActor(actor);
    const ref = text(externalReference, 120);
    if (ref.length < 4 || !/^[A-Za-z0-9._\-/ ]+$/.test(ref)) {
      throw httpError(400, "EXTERNAL_REFERENCE_REQUIRED", "Indiquez le numéro de déclaration attribué par CANAFE.");
    }
    return transition(
      id,
      ["approved"],
      { status: "submitted", submittedBy: a, submittedAt: new Date(now()), externalReference: ref },
      { action: "submitted", actor: a, note: ref, at: a.at }
    );
  }

  return { list, get, prepare, approve, reject, markSubmitted };
}

let singleton = null;
function getRegulatoryReportService() {
  if (!singleton) {
    const { getTxConn, getUsersConn } = require("../../config/db");
    singleton = createRegulatoryReportService({
      getModel: () => require("../../models/RegulatoryReport")(getTxConn()),
      getUserModel: () => require("../../models/User")(getUsersConn()),
    });
  }
  return singleton;
}

module.exports = { ALLOWED_ROLES, createRegulatoryReportService, getRegulatoryReportService };
