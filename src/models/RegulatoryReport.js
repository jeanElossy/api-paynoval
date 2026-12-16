"use strict";

/**
 * Déclaration réglementaire à établir (2026-12-16) — aujourd'hui les
 * télévirements internationaux à déclarer à CANAFE (EFTR).
 *
 * Une obligation est DÉTECTÉE par le serveur (`services/regulatory/eftrScanner.js`),
 * jamais saisie à la main ; elle ne s'efface jamais. Cycle, en quatre-yeux :
 *   pending → prepared (une personne : « à déclarer » ou « non requise », motif)
 *           → approved (une AUTRE personne) → submitted (référence de CANAFE)
 *           → not_required (si la préparation concluait « non requise »)
 * Un refus d'approbation ramène à `pending`. `submitted` et `not_required` sont
 * définitifs. Chaque geste est ajouté à `history` (ajout seul).
 *
 * Aucune donnée personnelle lisible ici : identifiants, références et montants.
 * Les nom, adresse, date de naissance et profession sont relus dans la base
 * Users au moment de préparer (règle du voyage), jamais copiés.
 */

const mongoose = require("mongoose");

const actor = new mongoose.Schema(
  { staffId: String, email: String, role: String, at: Date },
  { _id: false }
);

const historyEntry = new mongoose.Schema(
  {
    action: { type: String, required: true },
    actor: { type: actor, required: true },
    note: { type: String, default: null, maxlength: 2000 },
    at: { type: Date, required: true },
  },
  { _id: false }
);

const STATUSES = Object.freeze(["pending", "prepared", "approved", "submitted", "not_required"]);

const schema = new mongoose.Schema(
  {
    regulator: { type: String, enum: ["CANAFE"], required: true, immutable: true },
    kind: { type: String, enum: ["EFTR"], required: true, immutable: true },
    mode: { type: String, enum: ["live"], required: true, immutable: true },
    groupKey: { type: String, required: true, immutable: true },
    direction: { type: String, enum: ["outgoing", "incoming"], required: true, immutable: true },
    grouping: { type: String, enum: ["single", "aggregate_24h"], required: true, immutable: true },
    personKey: { type: String, required: true, immutable: true },
    subjectUserId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true, index: true },
    transactionIds: { type: [mongoose.Schema.Types.ObjectId], required: true, immutable: true },
    references: { type: [String], default: [], immutable: true },
    totalCad: { type: mongoose.Schema.Types.Decimal128, required: true, immutable: true },
    thresholdCad: { type: Number, required: true, immutable: true },
    windowStart: { type: Date, required: true, immutable: true },
    windowEnd: { type: Date, required: true, immutable: true },
    triggeredAt: { type: Date, required: true, immutable: true },
    dueAt: { type: Date, required: true, immutable: true },
    detectedAt: { type: Date, required: true, immutable: true },

    status: { type: String, enum: STATUSES, required: true, default: "pending" },
    outcome: { type: String, enum: ["report", "not_required", null], default: null },
    preparedBy: { type: actor, default: null },
    preparationNote: { type: String, default: null, maxlength: 2000 },
    approvedBy: { type: actor, default: null },
    submittedBy: { type: actor, default: null },
    submittedAt: { type: Date, default: null },
    externalReference: { type: String, default: null, maxlength: 120 },
    history: { type: [historyEntry], default: [] },
  },
  { timestamps: true, collection: "regulatory_reports", versionKey: false }
);

// Une obligation détectée une seule fois, quel que soit le nombre de tours.
schema.index({ groupKey: 1 }, { unique: true, name: "uniq_regulatory_report_group" });
// File de travail : ce qui reste à faire, par échéance.
schema.index({ status: 1, dueAt: 1 }, { name: "regulatory_report_queue" });
// Une transaction n'est couverte qu'une fois : recherche des transactions déjà déclarées.
schema.index({ transactionIds: 1 }, { name: "regulatory_report_transactions" });

module.exports = (conn = mongoose) =>
  conn.models.RegulatoryReport || conn.model("RegulatoryReport", schema);
module.exports.STATUSES = STATUSES;
