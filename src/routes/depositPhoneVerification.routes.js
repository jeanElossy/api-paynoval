"use strict";

/**
 * ============================================================================
 * VÉRIFICATION D'UN NUMÉRO DE DÉPÔT — `/api/v1/phone-verification`
 * ============================================================================
 *
 * Ce chemin est celui que l'application mobile appelle DÉJÀ
 * (`payNoval-master/tools/api.js`, `GATEWAY_PHONE_VERIFY_*`). Il rendait 404 :
 * le bord ne montait rien à cette adresse et ne relayait pas le préfixe. Le
 * conserver à l'identique évite de faire dépendre le correctif d'une mise à
 * jour du mobile — les anciennes installations sont réparées sans rien publier.
 *
 * ⚠️ À NE PAS CONFONDRE avec `/api/v1/verification/start-phone` du backend
 * principal, qui vérifie le numéro DU COMPTE et écrit `users.phoneVerified`.
 * Deux capacités, deux propriétaires, deux chemins — c'est leur confusion qui a
 * produit trois implémentations dont une morte.
 */

const express = require("express");
const { sharedRateLimit } = require("../middleware/sharedRateLimit");
const { body, query } = require("express-validator");

const { protect } = require("../middleware/authMiddleware");
const requestValidator = require("../middleware/requestValidator");
const { list } = require("../controllers/depositPhoneVerification.controller");

const { assertOwnPhone } = require("../services/transactions/withdrawOwnership");
const runtime = require("../services/transactions/shared/runtime");

const router = express.Router();

/**
 * SEUL LE NUMÉRO DU COMPTE (2026-12-26). Un dépôt ne peut plus venir d'un autre
 * numéro : envoyer un code pour en prouver un ferait payer un SMS pour finir par
 * un refus. Le numéro du compte est déjà prouvé à l'inscription, donc répondu
 * « de confiance ». Les anciennes apps affichent ce refus tel quel.
 */
async function answerForAccountPhone(req, res, next) {
  const source = req.method === "GET" ? req.query : req.body;

  try {
    // `protect` ne transporte pas le numéro : le profil est relu en base.
    const profile = await runtime.User.findById(req.user?._id || req.user?.id)
      .select("phone phoneNumber country selectedCountry")
      .lean();
    if (!profile) return res.status(401).json({ success: false, error: "Non autorisé.", code: "UNAUTHENTICATED" });

    const phoneE164 = assertOwnPhone({
      operationType: "DEPOSIT",
      phone: source.phoneNumber,
      country: source.country || "",
      user: { ...profile, country: profile.country || profile.selectedCountry || "" },
    });

    return res.json({ success: true, data: { phoneE164, trusted: true, status: "trusted" } });
  } catch (err) {
    // Une panne reste une panne : jamais déguisée en refus.
    if (!/^DEPOSIT_/.test(String(err?.code || ""))) return next(err);
    return res.status(err.status).json({ success: false, error: err.message, message: err.message, code: err.code });
  }
}

/**
 * ⚠️ SEAU PAR UTILISATEUR, PAS PAR ADRESSE IP.
 *
 * Tx-Core ne voit que les adresses de la passerelle : compter par IP mettrait
 * tous les clients dans un seul seau, et un utilisateur seul suffirait à
 * renvoyer 429 à tout le monde. C'est arrivé le 2026-08-19 sur
 * `GET /api/v1/transactions` ; voir `utils/rateLimitKey.js`.
 *
 * Ce limiteur est un FILET, pas le contrôle. Le vrai anti-abus est en base
 * (délai de renvoi, quota par fenêtre, blocage), parce qu'il doit survivre au
 * redémarrage du processus et valoir pour toutes les instances.
 */
function seauUtilisateur(req) {
  const id = req.user?._id || req.user?.id;
  return id ? `u:${String(id)}` : `ip:${req.ip || "inconnu"}`;
}

const limiteurEnvoi = sharedRateLimit({
  prefix: "rl:tx-core-otp-send:",
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: seauUtilisateur,
  message: {
    success: false,
    error: "Trop de demandes de vérification. Réessaie plus tard.",
    code: "OTP_RATE_LIMIT",
  },
});

const limiteurLecture = sharedRateLimit({
  prefix: "rl:tx-core-otp-read:",
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: seauUtilisateur,
  message: {
    success: false,
    error: "Trop de requêtes.",
    code: "RATE_LIMIT",
  },
});

/**
 * `protect` AVANT le limiteur : sans `req.user`, le seau retomberait sur l'IP
 * de la passerelle — c'est-à-dire sur un seau commun à tous les clients.
 */
router.get(
  "/status",
  protect,
  limiteurLecture,
  query("phoneNumber").exists().isString().trim().isLength({ min: 4, max: 20 }),
  query("country").optional().isString().trim().isLength({ max: 4 }),
  requestValidator,
  answerForAccountPhone
);

router.post(
  "/start",
  protect,
  limiteurEnvoi,
  body("phoneNumber").exists().isString().trim().isLength({ min: 4, max: 20 }),
  body("country").optional().isString().trim().isLength({ max: 4 }),
  body("channel").optional().isString().trim().isIn(["sms", "whatsapp", "call"]),
  requestValidator,
  answerForAccountPhone
);

router.post(
  "/verify",
  protect,
  limiteurEnvoi,
  body("phoneNumber").exists().isString().trim().isLength({ min: 4, max: 20 }),
  body("country").optional().isString().trim().isLength({ max: 4 }),

  /**
   * Le code est borné en longueur ET restreint aux chiffres. Sans cette borne,
   * une chaîne arbitraire est relayée jusqu'à Twilio : on paie une vérification
   * facturée pour une valeur qui ne pouvait pas être un code.
   */
  body("code").exists().isString().trim().isLength({ min: 4, max: 10 }).isNumeric(),

  requestValidator,
  answerForAccountPhone
);

router.get("/list", protect, limiteurLecture, list);

module.exports = router;
module.exports.answerForAccountPhone = answerForAccountPhone;
