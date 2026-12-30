"use strict";

/**
 * Réclamation d'un transfert par son destinataire — base transactions
 * (2026-11-04, `services/transferClaims/`).
 *
 * Un document par transfert vers un portefeuille mobile money ou une carte.
 * Il ne porte AUCUN montant : l'argent se lit sur la transaction et au grand
 * livre. Il porte ce qui prouve que la bonne personne réclame :
 *
 *   - l'EMPREINTE du jeton du lien (jamais le jeton) ;
 *   - le numéro du destinataire, illisible par défaut (`select: false`) ;
 *   - l'EMPREINTE du code envoyé avec le lien, et celle d'un code demandé
 *     depuis la page (jamais les codes) ;
 *   - les essais manqués, qui bloquent le lien à `MAX_FAILED_ATTEMPTS`.
 *
 * Rien n'est effacé : un lien utilisé, refusé ou bloqué reste en base comme
 * trace (invariant 4). Le statut ne fait qu'avancer.
 */

const mongoose = require("mongoose");
const { MODE_VALUES } = require("../utils/accountMode");
const { CLAIM_STATUSES, MAX_FAILED_ATTEMPTS } = require("../services/transferClaims/claimRules");

const schema = new mongoose.Schema(
  {
    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable: true,
    },

    /** Mode de la transaction : une réclamation ne change jamais de monde. */
    mode: { type: String, enum: MODE_VALUES, required: true, immutable: true },

    sender: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },

    tokenHash: { type: String, required: true },

    recipientPhoneE164: { type: String, required: true, select: false, immutable: true },
    recipientPhoneLast4: { type: String, default: "" },

    status: {
      type: String,
      enum: Object.values(CLAIM_STATUSES),
      default: CLAIM_STATUSES.OPEN,
    },

    /** Expire avec la transaction (`autoCancelAt`). */
    expiresAt: { type: Date, required: true },

    failedAttempts: { type: Number, default: 0, min: 0, max: MAX_FAILED_ATTEMPTS },

    /**
     * Code envoyé DANS le SMS du lien (2026-12-27) : il vit et meurt avec le
     * lien. `linkCodeSentAt` : le backend a confirmé que le SMS le portait.
     */
    linkCodeHash: { type: String, default: null, select: false },
    linkCodeSentAt: { type: Date, default: null },

    /** Code demandé depuis la page, en secours : dix minutes. */
    otpHash: { type: String, default: null, select: false },
    otpExpiresAt: { type: Date, default: null },
    otpSendCount: { type: Number, default: 0, min: 0 },
    otpLastSentAt: { type: Date, default: null },

    /**
     * SIMULATION SEULEMENT : le code en clair, pour l'afficher à la place du
     * SMS qui n'est pas envoyé. Refusé sur un lien réel (garde ci-dessous).
     */
    sandboxOtp: { type: String, default: null, select: false },

    linkSmsSentAt: { type: Date, default: null },
    // Dernier envoi en échec : le destinataire n'a AUCUN lien valable (2026-12-26).
    linkSmsFailedAt: { type: Date, default: null },
    // Renvois du lien par l'expéditeur (2026-12-16) : compteur et horodatage.
    linkResendCount: { type: Number, default: 0, min: 0 },
    linkLastResentAt: { type: Date, default: null },
    // Renvois par l'équipe (2026-12-30) : comptés à part, l'agent est gardé.
    staffResendCount: { type: Number, default: 0, min: 0 },
    staffLastResentBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    claimedAt: { type: Date, default: null },
    /**
     * Identité du destinataire (2026-12-15, `recipientIdentityRules.js`) :
     * exigée au premier envoi vers ce numéro ou dès le seuil de montant ;
     * décidée À LA CRÉATION, jamais assouplie ensuite. `applicantId` (Sumsub)
     * n'est jamais renvoyé au client.
     */
    identityCheck: {
      required: { type: Boolean, default: false, immutable: true },
      reason: { type: String, default: null, immutable: true },
      status: {
        type: String,
        enum: ["not_required", "required", "pending", "approved", "rejected", "review"],
        default: "not_required",
      },
      applicantId: { type: String, default: null, select: false },
      startedAt: { type: Date, default: null },
      decidedAt: { type: Date, default: null },
    },
    // Code SMS + réponse vérifiés, en attente de l'identité.
    proofsVerifiedAt: { type: Date, default: null },
    refusedAt: { type: Date, default: null },
    lockedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: "transfer_claims",
  }
);

schema.index({ transaction: 1 }, { unique: true });
schema.index({ tokenHash: 1 }, { unique: true });
// Garde-fou « nouveau numéro » (2026-12-15) : ce compte a-t-il déjà payé ce
// numéro ? (`services/payoutRecipients/newRecipientGuard.js`). Index à poser
// par `npm run indexes:apply` — le démarrage le signale tant qu'il manque.
schema.index({ sender: 1, mode: 1, recipientPhoneE164: 1 }, { name: "claim_sender_recipient_phone" });

// Listes du back-office (2026-12-30) : par état, les plus récents d'abord.
schema.index({ status: 1, createdAt: -1 });
schema.index({ createdAt: -1 });

schema.pre("validate", function () {
  // Un code en clair n'a rien à faire sur un lien qui porte de l'argent réel.
  if (this.mode !== "sandbox" && this.sandboxOtp) {
    throw new Error("sandboxOtp interdit hors simulation");
  }
});

module.exports = (conn = mongoose) =>
  conn.models.TransferClaim || conn.model("TransferClaim", schema);
