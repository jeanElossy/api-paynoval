"use strict";

const mongoose = require("mongoose");
const { currentRequestId } = require("../utils/requestContext");
const crypto = require("crypto");

function isPlainObject(v) {
  return v && typeof v === "object" && !Array.isArray(v);
}

function normCurrency(v) {
  const s = String(v || "").trim().toUpperCase();
  if (!s) return null;
  if (s.length < 3 || s.length > 4) return null;
  return s;
}

const { serializeTransaction } = require("./transactionSerializer");
const { MODE_VALUES } = require("../utils/accountMode");
const { refuseClosingWithHeldFunds } = require("../services/transactions/shared/heldFundsGuard");

function normalizeMixedObject(v) {
  return isPlainObject(v) ? v : null;
}

const FLOWS = [
  "PAYNOVAL_INTERNAL_TRANSFER",
  "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
  "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
  "CARD_TOPUP_TO_PAYNOVAL",
  "PAYNOVAL_TO_CARD_PAYOUT",
  // Interac (2026-12-16) : dépôt par demande d'argent, retrait vers soi.
  "INTERAC_COLLECTION_TO_PAYNOVAL",
  "PAYNOVAL_TO_INTERAC_PAYOUT",
  "UNKNOWN_FLOW",
  null,
];

// Périmètre arrêté le 2026-09-08 : trois rails, et rien d'autre.
// `stripe`, `bank`, `stripe2momo`, `flutterwave`, `cashin` et `cashout` en ont
// été retirés — les quatre premiers ne sont plus au périmètre produit,
// `flutterwave` est un OPÉRATEUR du rail mobile money (pas un rail), et
// cashin/cashout n'ont jamais été routés nulle part. Voir `tools/amlLimits.js`.
const RAILS = ["paynoval", "mobilemoney", "visa_direct", "interac", null];

const STATUSES = [
  "created",
  "pending",
  "pending_review",
  "processing",
  "confirmed",
  "cancelled",
  "refunded",
  "relaunch",
  "locked",
  "failed",
];

const OPERATION_KINDS = [
  "transfer",
  "bonus",
  "cashback",
  "purchase",
  "adjustment_credit",
  "adjustment_debit",
  "cagnotte_participation",
  "cagnotte_withdrawal",
  "generic",
  null,
];

function isInternalFlow(flow) {
  return flow === "PAYNOVAL_INTERNAL_TRANSFER";
}

function isOutboundPayoutFlow(flow) {
  return [
    "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
      "PAYNOVAL_TO_CARD_PAYOUT",
      "PAYNOVAL_TO_INTERAC_PAYOUT",
  ].includes(flow);
}

function isInboundCollectionFlow(flow) {
  return [
    "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
      "CARD_TOPUP_TO_PAYNOVAL",
      "INTERAC_COLLECTION_TO_PAYNOVAL",
  ].includes(flow);
}

function requiresLocalSender(flow) {
  return isInternalFlow(flow) || isOutboundPayoutFlow(flow);
}

function requiresLocalReceiver(flow) {
  return isInternalFlow(flow) || isInboundCollectionFlow(flow);
}

function requiresSecurityChallenge(flow) {
  return isInternalFlow(flow) || isOutboundPayoutFlow(flow);
}

const transactionSchema = new mongoose.Schema(
  {
    /**
     * Mode du compte qui a initié la transaction — `utils/accountMode.js`.
     *
     * Requis, SANS défaut : une transaction dont le mode n'a pas été posé
     * explicitement ne s'écrit pas (règle B.2). Un défaut « live » ferait
     * d'un oubli dans un handler de simulation un ordre de paiement réel.
     * Immuable : le mode d'une transaction ne se réécrit jamais.
     */
    mode: {
      type: String,
      enum: MODE_VALUES,
      required: true,
      immutable: true,
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ userId: 1, createdAt: -1 }`, dont `userId` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    internalImported: {
      type: Boolean,
      default: false,
      index: true,
    },

    /**
     * Hors des plafonds et de l'anti-doublon. Simulation seulement : l'historique
     * de départ, et ce qu'une réinitialisation a remis à zéro. Sans cela, une
     * reprise de tournage après réinitialisation butait sur les prises d'avant.
     */
    excludedFromUsage: {
      type: Boolean,
      default: undefined,
    },

    reference: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },

    idempotencyKey: {
      type: String,
      default: undefined,
      trim: true,
    },

    verificationToken: {
      type: String,
      select: false,
      default: null,
      /**
       * ⚠️ NI `unique` NI `sparse` ICI — l'unicité de ce champ est portée par
       * l'index PARTIEL déclaré plus bas, et une clé ne peut avoir qu'un index.
       *
       * Le partiel n'est pas un habillage du sparse : `sparse` ignore les
       * champs ABSENTS, pas les champs à `null`. Avec `default: null`, un index
       * unique sparse compte donc `null` comme une valeur — et la deuxième
       * transaction sans jeton aurait été refusée. Seul le `pre("save")`, qui
       * repasse le champ à `undefined`, empêchait ce défaut de se manifester.
       *
       * `partialFilterExpression: { $exists: true, $type: "string" }` dit la
       * règle voulue directement, sans dépendre de ce hook.
       */
    },

    flow: {
      type: String,
      enum: FLOWS,
      default: "PAYNOVAL_INTERNAL_TRANSFER",
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ flow: 1, status: 1, createdAt: -1 }`, dont `flow` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    operationKind: {
      type: String,
      enum: OPERATION_KINDS,
      default: "transfer",
      index: true,
    },

    /**
     * Opération DÉCLARÉE à l'initiation (2026-10-17) : dépôt, retrait vers soi
     * ou transfert à un tiers. Un envoi vers mobile money ou carte peut être
     * l'un OU l'autre et le flow ne le dit pas ; les plafonds par opération
     * (`services/limits/`) en dépendent. Posé une fois, immuable. `null` sur
     * l'historique antérieur — `limitUsage.operationsOfTransaction` le traite
     * sans rien supposer.
     */
    operationType: {
      type: String,
      enum: ["DEPOSIT", "WITHDRAW", "TRANSFER", null],
      default: null,
      immutable: true,
    },

    initiatedBy: {
      type: String,
      enum: ["user", "system", "admin", "job", null],
      default: "user",
      index: true,
    },

    context: {
      type: String,
      default: null,
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ context: 1, status: 1, createdAt: -1 }`, dont `context` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    contextId: {
      type: String,
      default: null,
      index: true,
    },

    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: function () {
        return !this.internalImported && requiresLocalSender(this.flow);
      },
      default: null,
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ sender: 1, createdAt: -1 }`, dont `sender` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    receiver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: function () {
        return !this.internalImported && requiresLocalReceiver(this.flow);
      },
      default: null,
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ receiver: 1, createdAt: -1 }`, dont `receiver` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    senderName: {
      type: String,
      trim: true,
      maxlength: 100,
      default: null,
    },

    senderEmail: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 100,
      match: /.+@.+\..+/,
      default: null,
    },

    nameDestinataire: {
      type: String,
      trim: true,
      maxlength: 100,
      default: null,
    },

    recipientEmail: {
      type: String,
      trim: true,
      lowercase: true,
      match: /.+@.+\..+/,
      default: null,
    },

    destination: {
      type: String,
      enum: RAILS,
      default: "paynoval",
      index: true,
    },

    funds: {
      type: String,
      enum: RAILS,
      default: "paynoval",
      index: true,
    },

    provider: {
      type: String,
      default: null,
      trim: true,
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ provider: 1, providerStatus: 1, createdAt: -1 }`, dont `provider` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    operator: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },

    country: {
      type: String,
      trim: true,
      maxlength: 100,
      default: null,
      index: true,
    },

    amount: {
      type: mongoose.Schema.Types.Decimal128,
      required: true,
      validate: {
        validator: (v) => parseFloat(v.toString()) >= 0.01,
        message: (props) => `Le montant doit être ≥ 0.01, reçu ${props.value}`,
      },
    },

    transactionFees: {
      type: mongoose.Schema.Types.Decimal128,
      default: mongoose.Types.Decimal128.fromString("0.00"),
      validate: {
        validator: (v) => parseFloat(v.toString()) >= 0,
        message: (props) =>
          `Les frais doivent être ≥ 0.00, reçus ${props.value}`,
      },
    },

    netAmount: {
      type: mongoose.Schema.Types.Decimal128,
      default: mongoose.Types.Decimal128.fromString("0.00"),
      validate: {
        validator: (v) => parseFloat(v.toString()) >= 0,
        message: (props) => `Le net doit être ≥ 0.00, reçu ${props.value}`,
      },
    },

    exchangeRate: {
      type: mongoose.Schema.Types.Decimal128,
      default: mongoose.Types.Decimal128.fromString("1.00"),
    },

    localAmount: {
      type: mongoose.Schema.Types.Decimal128,
      default: mongoose.Types.Decimal128.fromString("0.00"),
    },

    senderCurrencySymbol: {
      type: String,
      trim: true,
      maxlength: 4,
      default: null,
    },

    localCurrencySymbol: {
      type: String,
      trim: true,
      maxlength: 4,
      default: null,
    },

    currency: {
      type: String,
      default: null,
      trim: true,
      maxlength: 4,
      index: true,
    },

    amountSource: {
      type: mongoose.Schema.Types.Decimal128,
      default: null,
    },

    amountTarget: {
      type: mongoose.Schema.Types.Decimal128,
      default: null,
    },

    feeSource: {
      type: mongoose.Schema.Types.Decimal128,
      default: null,
    },

    fxRateSourceToTarget: {
      type: mongoose.Schema.Types.Decimal128,
      default: null,
    },

    currencySource: {
      type: String,
      default: null,
      trim: true,
      maxlength: 4,
      index: true,
    },

    currencyTarget: {
      type: String,
      default: null,
      trim: true,
      maxlength: 4,
      index: true,
    },

    money: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    pricingSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    pricingRuleApplied: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    pricingFxRuleApplied: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    feeSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    feeActual: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    feeId: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    treasuryRevenue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    treasuryRevenueCredited: {
      type: Boolean,
      default: false,
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ treasuryRevenueCredited: 1, createdAt: -1 }`, dont `treasuryRevenueCredited` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    treasuryRevenueCreditedAt: {
      type: Date,
      default: null,
    },

    treasuryUserId: {
      type: String,
      default: null,
      trim: true,
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ treasuryUserId: 1, treasurySystemType: 1, createdAt: -1 }`, dont `treasuryUserId` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    treasurySystemType: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },

    treasuryLabel: {
      type: String,
      default: null,
      trim: true,
    },

    securityQuestion: {
      type: String,
      trim: true,
      maxlength: 200,
      default: null,
    },

    securityAnswerHash: {
      type: String,
      select: false,
      default: null,
    },

    securityCode: {
      type: String,
      select: false,
      default: null,
    },

    attemptCount: {
      type: Number,
      default: 0,
    },

    lastAttemptAt: {
      type: Date,
      default: null,
    },

    lockedUntil: {
      type: Date,
      default: null,
    },

    autoCancelAt: {
      type: Date,
      default: null,
      index: true,
    },

    autoCancelledAt: {
      type: Date,
      default: null,
    },

    autoCancelReason: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },

    autoCancelLockAt: {
      type: Date,
      default: null,
      index: true,
    },

    autoCancelWorkerId: {
      type: String,
      default: "",
      trim: true,
      maxlength: 160,
    },

    lastAutoCancelError: {
      type: String,
      default: "",
      trim: true,
      maxlength: 2000,
    },

    amlSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    amlStatus: {
      type: String,
      default: null,
      index: true,
    },

    /**
     * ========================================================================
     * DOSSIER DE RISQUE — CE QUE L'OPÉRATEUR LIRA EN REVUE
     * ========================================================================
     *
     * ⚠️ CES DEUX CHAMPS DOIVENT ÊTRE DÉCLARÉS. Mongoose est en mode strict :
     * un champ non déclaré est jeté SILENCIEUSEMENT à l'écriture. Le handler
     * les poserait, la base ne les garderait pas, et la file de revue
     * n'afficherait que des transactions sans motif — sans qu'aucune erreur
     * n'apparaisse nulle part.
     *
     * `riskScore` est indexé : la file de revue se trie par risque décroissant,
     * et c'est la première chose qu'un opérateur demande.
     */
    riskScore: {
      type: Number,
      default: null,
      index: true,
    },

    /**
     * Les motifs, tels que `services/risk/riskScore.js` les a produits :
     * `[{ code, weight, detail }]`. C'est ce qui rend une décision
     * CONTESTABLE — un score seul ne s'explique ni au client, ni à un contrôle,
     * et six mois plus tard personne ne saura pourquoi ce virement a été retenu.
     */
    riskReasons: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    referralSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    /** Fee discount applied at creation: code, percent, amount, fee before. */
    promotion: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
      immutable: true,
    },

    /** Request that created this movement (invariant 11). Set once, by the hook below. */
    requestId: {
      type: String,
      default: null,
      maxlength: 128,
      immutable: true,
    },

    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    meta: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    description: {
      type: String,
      default: null,
    },

    orderId: {
      type: String,
      default: null,
      index: true,
    },

    status: {
      type: String,
      enum: STATUSES,
      default: "pending",
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ status: 1, createdAt: -1 }`, dont `status` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    confirmedAt: {
      type: Date,
      default: null,
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    cancelReason: {
      type: String,
      default: null,
    },

    refundedAt: {
      type: Date,
      default: null,
    },

    refundReason: {
      type: String,
      default: null,
    },

    validatedAt: {
      type: Date,
      default: null,
    },

    adminNote: {
      type: String,
      default: null,
    },

    reassignedAt: {
      type: Date,
      default: null,
    },

    archived: {
      type: Boolean,
      default: false,
      // A5.3 — PAS d'index simple ici : couvert par le composé
      // `{ archived: 1, createdAt: -1 }`, dont `archived` est le PRÉFIXE.
      // Le remettre recréerait l'index retiré par
      // `scripts/dropRedundantTransactionIndexes.js` au prochain
      // `npm run indexes:apply`, et le retrait serait annulé sans
      // que personne ne le voie.
    },

    archivedAt: {
      type: Date,
      default: null,
    },

    archivedBy: {
      type: String,
      default: null,
    },

    relaunchedAt: {
      type: Date,
      default: null,
    },

    relaunchedBy: {
      type: String,
      default: null,
    },

    relaunchCount: {
      type: Number,
      default: 0,
    },

    cancellationFee: {
      type: Number,
      default: 0,
    },

    cancellationFeeType: {
      type: String,
      enum: ["fixed", "percent"],
      default: "fixed",
    },

    cancellationFeePercent: {
      type: Number,
      default: 0,
    },

    cancellationFeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Fee",
      default: null,
    },

    fundsReserved: {
      type: Boolean,
      default: false,
      index: true,
    },

    fundsReservedAt: {
      type: Date,
      default: null,
    },

    fundsCaptured: {
      type: Boolean,
      default: false,
      index: true,
    },

    fundsCapturedAt: {
      type: Date,
      default: null,
    },

    beneficiaryCredited: {
      type: Boolean,
      default: false,
      index: true,
    },

    beneficiaryCreditedAt: {
      type: Date,
      default: null,
    },

    reserveReleased: {
      type: Boolean,
      default: false,
      index: true,
    },

    reserveReleasedAt: {
      type: Date,
      default: null,
    },

    /**
     * ⚠️ LE DRAPEAU QUI MANQUAIT AU PRÉLÈVEMENT DES FRAIS D'ANNULATION.
     *
     * Les quatre autres étapes monétaires en ont un (`fundsReserved`,
     * `fundsCaptured`, `beneficiaryCredited`, `reserveReleased`) et leurs
     * appelants testent systématiquement `if (!tx.<drapeau>)`. Les frais
     * d'annulation, eux, n'étaient gardés que par
     * `if (cancellationFee > 0 && treasuryMeta?.treasuryUserId)` — une
     * condition sur le MONTANT, pas sur ce qui a déjà été fait.
     *
     * Or la machine à états autorise le cycle `cancelled → relaunch →
     * cancelled`, et DEUX chemins d'annulation coexistent (`/cancel` côté
     * utilisateur, `services/cancellation.service.js` côté support). Une
     * seconde annulation reprélevait donc les frais :
     *
     *   - avec transaction Mongo : le grand livre refusait la seconde écriture
     *     (index de déduplication), la transaction annulait tout, et
     *     l'annulation LÉGITIME échouait sur une erreur opaque ;
     *   - en mode dégradé : le débit du portefeuille et le crédit de trésorerie
     *     étaient déjà validés et non annulables — frais prélevés DEUX FOIS,
     *     grand livre n'en enregistrant qu'un seul.
     *
     * `index: true` comme les autres : c'est ce qui permet de retrouver les
     * transactions concernées lors d'une réconciliation.
     */
    cancellationFeeCharged: {
      type: Boolean,
      default: false,
      index: true,
    },

    cancellationFeeChargedAt: {
      type: Date,
      default: null,
    },

    reversedAt: {
      type: Date,
      default: null,
    },

    providerReference: {
      type: String,
      default: null,
      trim: true,
      /**
       * ⚠️ PAS de `index: true` — l'index de ce champ est le `sparse` déclaré
       * plus bas. Deux déclarations sur la même clé ne peuvent pas coexister
       * en base : MongoDB refuse la seconde. Voir le contrôle générique dans
       * `test/schemaIndexCollisions.test.js`.
       */
    },

    providerStatus: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },

    /**
     * Réclamation par le destinataire (2026-11-04, `services/transferClaims`) :
     * l'instant où il a fourni le code SMS et la bonne réponse, et où le
     * versement a été autorisé.
     */
    claimedByRecipientAt: {
      type: Date,
      default: null,
    },

    executedAt: {
      type: Date,
      default: null,
    },

    webhookHistory: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },

    failure: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    settlement: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  {
    versionKey: false,
    timestamps: true,
  }
);

transactionSchema.index({ userId: 1, createdAt: -1 });
transactionSchema.index({ sender: 1, createdAt: -1 });
transactionSchema.index({ receiver: 1, createdAt: -1 });
transactionSchema.index({ receiver: 1, status: 1 });
transactionSchema.index({ status: 1, createdAt: -1 });
transactionSchema.index({ flow: 1, status: 1, createdAt: -1 });
transactionSchema.index({ provider: 1, providerStatus: 1, createdAt: -1 });
transactionSchema.index({ providerReference: 1 }, { sparse: true });
transactionSchema.index({ treasuryRevenueCredited: 1, createdAt: -1 });
transactionSchema.index(
  { treasuryUserId: 1, treasurySystemType: 1, createdAt: -1 }
);
transactionSchema.index({ archived: 1, createdAt: -1 });

transactionSchema.index({
  status: 1,
  autoCancelAt: 1,
  autoCancelLockAt: 1,
});

transactionSchema.index({
  autoCancelledAt: 1,
  status: 1,
});

transactionSchema.index(
  { sender: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      /**
       * `$ne` est INTERDIT dans un partialFilterExpression : MongoDB rejette la
       * création avec « Expression not supported in partial index ». L'index
       * n'était donc pas seulement absent de la base — il était INCRÉABLE, et
       * `autoIndex` étant coupé (`config/db.js:47`, sur toutes les
       * connexions), rien ne le signalait.
       * `$type` exprime la même intention (présent ET du bon type, donc ni
       * absent ni null) avec un opérateur autorisé.
       */
      sender: { $type: "objectId" },
      idempotencyKey: { $type: "string", $gt: "" },
    },
  }
);

transactionSchema.index(
  { userId: 1, reference: 1 },
  {
    unique: true,
    partialFilterExpression: {
      userId: { $type: "objectId" },
      reference: { $type: "string", $gt: "" },
    },
  }
);

transactionSchema.index(
  { userId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      userId: { $type: "objectId" },
      idempotencyKey: { $type: "string", $gt: "" },
    },
  }
);

transactionSchema.index(
  { verificationToken: 1 },
  {
    unique: true,
    partialFilterExpression: {
      verificationToken: { $exists: true, $type: "string" },
    },
  }
);

/**
 * La représentation publique vit dans `models/transactionSerializer.js`.
 *
 * Elle en est sortie le 2026-08-25 : `listInternal` lit désormais en `.lean()`,
 * donc sans `toJSON()`, et c'était `toJSON()` qui retirait `securityAnswerHash`,
 * `verificationToken` et `securityCode`. Deux chemins doivent produire le même
 * objet ; ils appellent donc la même fonction, plutôt que d'en tenir deux copies
 * qui finiraient par diverger.
 */
transactionSchema.set("toJSON", {
  transform(_doc, ret) {
    return serializeTransaction(ret);
  },
});

// One place, so no creation path can forget it: seven code paths create a
// transaction. Outside a request (a cron), it stays null.
transactionSchema.pre("validate", function attachRequestId() {
  if (this.isNew && !this.requestId) this.requestId = currentRequestId();
});

transactionSchema.pre("save", function keepNoHeldFunds() {
  refuseClosingWithHeldFunds(this);
});

transactionSchema.pre("validate", function () {
  // Réservé à la simulation : une transaction réelle compte toujours.
  if (this.mode !== "sandbox") this.excludedFromUsage = undefined;

  const systemReferralTx =
    this.initiatedBy === "system" ||
    this.context === "referral_bonus" ||
    this.type === "referral_bonus" ||
    this.operationKind === "bonus";

  const mustHaveVerificationToken =
    requiresSecurityChallenge(this.flow) &&
    !this.internalImported &&
    !systemReferralTx;

  if (this.isNew) {
    if (mustHaveVerificationToken) {
      if (!this.verificationToken) {
        this.verificationToken = crypto.randomBytes(32).toString("hex");
      }
    } else {
      this.verificationToken = undefined;
    }
  } else if (!mustHaveVerificationToken) {
    this.verificationToken = undefined;
  }

  if (typeof this.reference === "string") {
    const trimmedRef = this.reference.trim();
    if (trimmedRef) this.reference = trimmedRef;
  }

  if (typeof this.idempotencyKey === "string") {
    const trimmed = this.idempotencyKey.trim();
    this.idempotencyKey = trimmed || undefined;
  } else if (this.idempotencyKey == null) {
    this.idempotencyKey = undefined;
  }

  if (this.currency != null) this.currency = normCurrency(this.currency);
  if (this.currencySource != null) {
    this.currencySource = normCurrency(this.currencySource);
  }
  if (this.currencyTarget != null) {
    this.currencyTarget = normCurrency(this.currencyTarget);
  }
  if (this.senderCurrencySymbol != null) {
    this.senderCurrencySymbol = normCurrency(this.senderCurrencySymbol);
  }
  if (this.localCurrencySymbol != null) {
    this.localCurrencySymbol = normCurrency(this.localCurrencySymbol);
  }

  if (typeof this.treasurySystemType === "string") {
    const t = this.treasurySystemType.trim().toUpperCase();
    this.treasurySystemType = t || null;
  }

  if (typeof this.treasuryUserId === "string") {
    const t = this.treasuryUserId.trim();
    this.treasuryUserId = t || null;
  }

  if (typeof this.treasuryLabel === "string") {
    const t = this.treasuryLabel.trim();
    this.treasuryLabel = t || null;
  }

  if (this.internalImported) {
    if (!this.userId && this.sender) this.userId = this.sender;

    const cur =
      normCurrency(this.currency) ||
      normCurrency(this.currencySource) ||
      normCurrency(this.senderCurrencySymbol);

    if (cur) {
      if (!this.senderCurrencySymbol) this.senderCurrencySymbol = cur;
      if (!this.localCurrencySymbol) this.localCurrencySymbol = cur;
      if (!this.currencySource) this.currencySource = cur;
      if (!this.currencyTarget) this.currencyTarget = cur;
    }

    if (this.netAmount == null) {
      try {
        this.netAmount = mongoose.Types.Decimal128.fromString(
          String(this.amount || "0.00")
        );
      } catch {}
    }
  }

  if (!requiresSecurityChallenge(this.flow) || systemReferralTx) {
    this.securityQuestion = null;
    this.securityAnswerHash = null;
    this.securityCode = null;
  }

  this.metadata = normalizeMixedObject(this.metadata);
  this.meta = normalizeMixedObject(this.meta);
  this.pricingSnapshot = normalizeMixedObject(this.pricingSnapshot);
  this.treasuryRevenue = normalizeMixedObject(this.treasuryRevenue);
  this.amlSnapshot = normalizeMixedObject(this.amlSnapshot);
  this.referralSnapshot = normalizeMixedObject(this.referralSnapshot);
  this.feeSnapshot = normalizeMixedObject(this.feeSnapshot);
  this.feeActual = normalizeMixedObject(this.feeActual);
  this.money = isPlainObject(this.money) ? this.money : null;
  this.failure = normalizeMixedObject(this.failure);
  this.settlement = normalizeMixedObject(this.settlement);
});

transactionSchema.virtual("isPending").get(function () {
  return this.status === "pending" || this.status === "pending_review";
});

transactionSchema.virtual("isFinal").get(function () {
  return ["confirmed", "cancelled", "refunded", "failed"].includes(this.status);
});

transactionSchema.virtual("hasPricingSnapshot").get(function () {
  return !!this.pricingSnapshot && typeof this.pricingSnapshot === "object";
});

module.exports = (conn = mongoose) =>
  conn.models.Transaction || conn.model("Transaction", transactionSchema);

/**
 * Exposé pour que la liste des statuts valides soit VÉRIFIABLE depuis l'extérieur
 * — même motif que `RETENTION_SECONDS` sur `IdempotencyRecord`.
 *
 * Sans cet export, la seule façon de connaître les statuts autorisés était
 * d'ouvrir ce fichier. C'est ainsi que `tx.status = "completed"` a pu vivre dans
 * deux gestionnaires : rien ne pouvait le contredire automatiquement.
 * `test/transactionStatusInvariant.test.js` s'en sert désormais.
 */
module.exports.STATUSES = Object.freeze([...STATUSES]);