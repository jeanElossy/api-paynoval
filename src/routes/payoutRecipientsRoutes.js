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
 *   3. `requireVerifiedAccount` — comptes VÉRIFIÉS seulement (décision du
 *                             2026-12-13) : KYC validé, e-mail et téléphone
 *                             confirmés, compte non bloqué. MÊME règle et MÊMES
 *                             codes que pour envoyer (428 / 403), corps intact.
 *                             Ferme la porte aux comptes créés pour fouiller des
 *                             noms. AVANT le plafond : un compte non éligible
 *                             n'atteint jamais l'opérateur, il n'a donc rien à
 *                             décompter — et il retrouve son quota entier une
 *                             fois vérifié ;
 *   4. plafond par compte   — AVANT la validation : une saisie invalide compte
 *                             aussi, sinon on sonderait le format gratuitement ;
 *   5. contrôleur.
 *
 * Aucun garde de contrôle de service ni d'AML : aucun argent ne bouge, rien
 * n'est écrit. Le lien de réclamation, la réserve et le règlement ne sont pas
 * concernés.
 */

const express = require("express");

const { protect } = require("../middleware/authMiddleware");
const requireProvenUser = require("../middleware/requireProvenUser");
const { requireVerifiedAccount } = require("../middleware/requireTransactionEligibility");
const { createRecipientVerifyLimiter } = require("../middleware/recipientVerifyLimiter");
const { createSharedLimiterStore } = require("../services/sharedLimiterStore");
const controller = require("../controllers/payoutRecipientsController");

const router = express.Router();

const verifyLimiter = createRecipientVerifyLimiter({
  store: createSharedLimiterStore({ prefix: "rl:tx-core-recipient-verify:" }).store,
});

router.post("/verify", protect, requireProvenUser, requireVerifiedAccount, verifyLimiter, controller.verify);

module.exports = router;
