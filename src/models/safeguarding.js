"use strict";

/**
 * PROTECTION DES FONDS CLIENTS (2026-12-30) : comptes où ces fonds sont gardés,
 * total dû figé chaque jour, relevés de banque, écarts expliqués.
 *
 * Le total du jour et les écarts sont en AJOUT SEUL. Un compte et un relevé ne
 * changent que d'état, et chaque passage exige l'état de départ dans son filtre.
 */

const mongoose = require("mongoose");

const { Decimal128 } = mongoose.Schema.Types;
const amount = () => ({ type: Decimal128, required: true });
const DAY = { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/, immutable: true };
const CURRENCY = { type: String, required: true, uppercase: true, match: /^[A-Z]{3}$/, immutable: true };

const actor = new mongoose.Schema(
  { staffId: { type: String, required: true }, email: { type: String, default: null }, at: { type: Date, required: true } },
  { _id: false }
);

const PROTECTIONS = Object.freeze(["segregated_account", "trust_account", "insurance", "guarantee"]);

const accountSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, maxlength: 80, immutable: true },
    institution: { type: String, required: true, maxlength: 120, immutable: true },
    country: { type: String, required: true, uppercase: true, match: /^[A-Z]{2}$/, immutable: true },
    currency: CURRENCY,
    protection: { type: String, required: true, enum: PROTECTIONS, immutable: true },
    // Jamais le numéro complet : il ouvre un virement.
    lastDigits: { type: String, required: true, match: /^[0-9A-Z]{4}$/, immutable: true },
    status: { type: String, enum: ["proposed", "active", "rejected", "closed"], default: "proposed" },
    proposedBy: { type: actor, required: true, immutable: true },
    decidedBy: { type: actor, default: null },
    closedBy: { type: actor, default: null },
    reason: { type: String, default: null, maxlength: 500 },
  },
  { collection: "tx_safeguarding_accounts", timestamps: true }
);

const daySchema = new mongoose.Schema(
  {
    day: DAY,
    currency: CURRENCY,
    wallets: amount(),
    vaults: amount(),
    owed: amount(),
    // Ordres déjà partis, bénéficiaire pas encore crédité : suivis à part, hors du total à garder.
    inTransit: amount(),
    // Un solde négatif ne réduit jamais ce qui est dû aux autres.
    negativeWallets: { type: Number, required: true, min: 0 },
    // Soldes sans montant lisible : le total est alors incomplet et ne prouve rien.
    unreadable: { type: Number, required: true, min: 0 },
    ledgerCheckedAt: { type: Date, default: null },
    ledgerHealthy: { type: Boolean, default: null },
    computedAt: { type: Date, required: true },
  },
  { collection: "tx_safeguarding_days", timestamps: { createdAt: true, updatedAt: false } }
);
daySchema.index({ day: 1, currency: 1 }, { unique: true, name: "uniq_safeguarding_day" });

const statementSchema = new mongoose.Schema(
  {
    account: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
    currency: CURRENCY,
    day: DAY,
    balance: { ...amount(), immutable: true },
    evidence: { type: String, required: true, maxlength: 200, immutable: true },
    status: { type: String, enum: ["entered", "confirmed", "rejected"], default: "entered" },
    enteredBy: { type: actor, required: true, immutable: true },
    decidedBy: { type: actor, default: null },
    reason: { type: String, default: null, maxlength: 500 },
  },
  { collection: "tx_safeguarding_statements", timestamps: true }
);
// Un seul relevé vivant par compte et par jour ; un relevé refusé laisse la place au suivant.
statementSchema.index(
  { account: 1, day: 1 },
  { unique: true, name: "uniq_safeguarding_statement", partialFilterExpression: { status: { $in: ["entered", "confirmed"] } } }
);
statementSchema.index({ day: 1 });

const gapSchema = new mongoose.Schema(
  {
    day: DAY,
    currency: CURRENCY,
    missing: amount(),
    cause: { type: String, required: true, maxlength: 2000 },
    correction: { type: String, required: true, maxlength: 2000 },
    prevention: { type: String, required: true, maxlength: 2000 },
    by: { type: actor, required: true },
  },
  { collection: "tx_safeguarding_gaps", timestamps: { createdAt: true, updatedAt: false } }
);
gapSchema.index({ day: 1, currency: 1 });

function refuse() {
  throw Object.assign(new Error("Le registre des fonds clients ne se réécrit pas."), { code: "SAFEGUARDING_IMMUTABLE", status: 500 });
}
function neverDeleted(schema) {
  schema.pre("deleteOne", { document: true, query: true }, refuse);
  for (const op of ["deleteMany", "findOneAndDelete", "replaceOne", "findOneAndReplace", "updateMany", "updateOne"]) schema.pre(op, refuse);
  schema.pre("save", function onlyNew() {
    if (!this.isNew) refuse();
  });
}
[accountSchema, daySchema, statementSchema, gapSchema].forEach(neverDeleted);
[daySchema, gapSchema].forEach((schema) => schema.pre("findOneAndUpdate", refuse));
/** Seul passage permis : d'un état nommé vers un autre. */
[accountSchema, statementSchema].forEach((schema) => schema.pre("findOneAndUpdate", function fromKnownState() {
  if (typeof this.getFilter()?.status !== "string") refuse();
}));

module.exports = function buildSafeguardingModels(conn) {
  if (!conn) throw new Error("Protection des fonds : connexion Mongoose requise (base transactions).");
  const model = (name, schema) => conn.models[name] || conn.model(name, schema);
  return {
    Account: model("SafeguardingAccount", accountSchema),
    Day: model("SafeguardingDay", daySchema),
    Statement: model("SafeguardingStatement", statementSchema),
    Gap: model("SafeguardingGap", gapSchema),
  };
};
module.exports.PROTECTIONS = PROTECTIONS;
