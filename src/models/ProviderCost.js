"use strict";

const mongoose = require("mongoose");

/**
 * CE QUE LE PRESTATAIRE NOUS FACTURE, OPÉRATION PAR OPÉRATION (2026-12-30).
 *
 * Registre À CÔTÉ du grand livre, comme le « balance transaction » de Stripe
 * (brut, frais, net) : il ne crée ni ne déplace d'argent, et rien sur le chemin
 * d'un paiement ne le lit. Il sert à la marge réelle du back-office.
 *
 * Un coût que le prestataire n'a pas donné reste `null` (« inconnu »), jamais
 * zéro. Une fois connu, il ne change plus : c'est une pièce comptable.
 */
const FLOWS = Object.freeze(["deposit", "payout", "guest_payment", "guest_refund"]);

const STATES = Object.freeze({ UNKNOWN: "unknown", KNOWN: "known" });

/** Pourquoi le coût manque. Table close : jamais un message du prestataire. */
const UNKNOWN_REASONS = Object.freeze([
  "unreadable",
  "not_found",
  "multiple",
  "not_final",
  "currency_mismatch",
  "fee_missing",
  "fee_invalid",
]);

const Decimal128 = mongoose.Schema.Types.Decimal128;

const rateSchema = new mongoose.Schema(
  {
    currency: { type: String, required: true, uppercase: true, trim: true },
    rate: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const schema = new mongoose.Schema(
  {
    provider: { type: String, required: true, lowercase: true, trim: true },
    kind: { type: String, required: true, enum: ["collection", "payout"] },
    flow: { type: String, required: true, enum: FLOWS },

    /** Document réglé par cette opération : clé d'unicité du registre. */
    operationId: { type: String, required: true, trim: true },
    reference: { type: String, required: true, trim: true },
    providerReference: { type: String, default: "", trim: true },
    operationAt: { type: Date, required: true },

    /** Identifiant sous lequel les revenus sont écrits au grand livre. */
    ledgerId: { type: mongoose.Schema.Types.ObjectId, default: null },

    amount: { type: Decimal128, required: true },
    currency: { type: String, required: true, uppercase: true, trim: true },

    state: { type: String, enum: Object.values(STATES), default: STATES.UNKNOWN },
    fee: { type: Decimal128, default: null },
    unknownReason: { type: String, enum: [null, ...UNKNOWN_REASONS], default: null },
    /** `false` : ordre passé avec une clé de TEST du prestataire. */
    livemode: { type: Boolean, default: null },

    /** Taux FIGÉS de l'opération, vers `marginCurrency`. Aucun taux du jour. */
    marginCurrency: { type: String, default: null, uppercase: true, trim: true },
    rates: { type: [rateSchema], default: [] },

    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: null },
    knownAt: { type: Date, default: null },
  },
  { collection: "tx_provider_costs", timestamps: true }
);

schema.index({ provider: 1, kind: 1, operationId: 1 }, { unique: true, name: "uniq_provider_cost_operation" });
schema.index({ flow: 1, operationAt: -1 });
schema.index({ operationAt: -1 });
schema.index({ state: 1, nextAttemptAt: 1 });

function refuse(message) {
  const err = new Error(message);
  err.code = "PROVIDER_COST_IMMUTABLE";
  err.status = 500;
  throw err;
}

/** Seul passage permis : inconnu → connu, et le filtre doit le dire. */
schema.pre("updateOne", function onlyUnknown() {
  if (this.getFilter()?.state !== STATES.UNKNOWN) refuse("Un coût prestataire connu ne se modifie pas.");
});

schema.pre("save", function onlyNew() {
  if (!this.isNew) refuse("Un coût prestataire ne se modifie que par le relevé automatique.");
});

for (const op of ["updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"]) {
  schema.pre(op, () => refuse("Un coût prestataire ne se modifie que par le relevé automatique."));
}

schema.pre("deleteOne", { document: true, query: true }, () => refuse("Un coût prestataire ne se supprime pas."));

for (const op of ["deleteMany", "findOneAndDelete"]) {
  schema.pre(op, () => refuse("Un coût prestataire ne se supprime pas."));
}

module.exports = function buildProviderCostModel(conn) {
  if (!conn) throw new Error("ProviderCost : connexion Mongoose requise (base transactions).");
  return conn.models.ProviderCost || conn.model("ProviderCost", schema);
};

module.exports.FLOWS = FLOWS;
module.exports.STATES = STATES;
module.exports.UNKNOWN_REASONS = UNKNOWN_REASONS;
