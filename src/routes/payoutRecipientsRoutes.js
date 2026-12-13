"use strict";

/**
 * ============================================================================
 * `/api/v1/payout-recipients` — NOM DU TITULAIRE AVANT L'ENVOI (2026-12-12)
 * ============================================================================
 *
 * `POST /verify` `{ rail, provider, phone }` → nom du titulaire, MASQUÉ, ou la
 * raison pour laquelle il n'est pas vérifiable. Appelée par la passerelle,
 * qui relaie le JWT de l'utilisateur.
 *
 * Ordre des gardes, et pourquoi :
 *   1. `protect`            — l'utilisateur, relu dans la base Users (mode compris) ;
 *   2. `requireProvenUser`  — identité PROUVÉE par son jeton, jamais seulement
 *                             assertée par un service ;
 *   3. plafond par compte   — AVANT la validation : une saisie invalide compte
 *                             aussi, sinon on sonderait le format gratuitement ;
 *   4. contrôleur.
 *
 * Aucun garde de contrôle de service ni d'AML : aucun argent ne bouge, rien
 * n'est écrit. Le lien de réclamation, la réserve et le règlement ne sont pas
 * concernés.
 */

const express = require("express");

const { protect } = require("../middleware/authMiddleware");
const requireProvenUser = require("../middleware/requireProvenUser");
const { createRecipientVerifyLimiter } = require("../middleware/recipientVerifyLimiter");
const { createSharedLimiterStore } = require("../services/sharedLimiterStore");
const controller = require("../controllers/payoutRecipientsController");

const router = express.Router();

const verifyLimiter = createRecipientVerifyLimiter({
  store: createSharedLimiterStore({ prefix: "rl:tx-core-recipient-verify:" }).store,
});

router.post("/verify", protect, requireProvenUser, verifyLimiter, controller.verify);

module.exports = router;
