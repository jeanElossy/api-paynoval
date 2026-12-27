"use strict";

/**
 * Mounted on POST /transactions/initiate BEFORE `idempotency()` (an SCA refusal
 * must not be frozen under the key) and before any normalizer: the signature
 * covers the body exactly as sent.
 * Pure decision: `services/security/transactionSignature.js`.
 */

const createError = require("http-errors");
const { getUsersConn } = require("../config/db");
const { readPaymentCode } = require("../services/security/paymentCode");
const {
  SIGNATURE_KIND_CODE,
  buildCodeSignedMessage,
  buildSignedMessage,
  decideCodeSignature,
  decideSignature,
  paymentDigest,
} = require("../services/security/transactionSignature");

let _Device = null;
function getDeviceModel() {
  if (_Device) return _Device;
  _Device = require("../models/Device")(getUsersConn());
  return _Device;
}

const MESSAGES = {
  SCA_REQUIRED: "Confirmation biométrique requise pour ce paiement.",
  SCA_DEVICE_NOT_BOUND:
    "Cet appareil n'est pas autorisé à valider des paiements. Autorisez-le avec votre mot de passe.",
  SCA_EXPIRED: "Confirmation expirée. Recommencez.",
  SCA_INVALID: "Confirmation invalide.",
  PAYMENT_CODE_REQUIRED: "Confirmez ce paiement avec votre code PayNoval.",
};

function requireTransactionSignature({ Device: injected } = {}) {
  return async function transactionSignature(req, res, next) {
    try {
      /**
       * Une identité seulement ASSERTÉE (jeton de service + `x-user-id`) était
       * DISPENSÉE de signature : avec le jeton de service, on pouvait initier
       * un paiement au nom de n'importe quel compte, sans son appareil
       * (2026-12-13). Aucun service n'initie de paiement pour un client : un
       * paiement exige la session du titulaire (`requireProvenUser` en amont),
       * et ce garde refuse lui aussi, en défense en profondeur.
       */
      if (req.auth?.assertedIdentity === true) {
        return next(createError(401, "Session utilisateur requise.", { code: "USER_TOKEN_REQUIRED" }));
      }

      const userId = String(req.user?._id || req.user?.id || "");
      if (!userId) return next(createError(401, "Non autorisé"));

      const Device = injected || getDeviceModel();

      const deviceSigningKey = req.device?.signingKey || null;
      /**
       * Un appareil lié puis BLOQUÉ compte encore : le bloquer, qui ne demande
       * aucun mot de passe, ne doit jamais lever la signature obligatoire
       * (2026-12-24, audit mobile). Seuls le mot de passe à la désactivation ou
       * au retrait de l'appareil la lèvent
       * (`paynoval-backend/services/devices/deviceProtection.js`).
       */
      const userHasBoundDevice = Boolean(
        await Device.exists({
          user: userId,
          "signingKey.publicKey": { $type: "string" },
          "signingKey.revokedAt": null,
        })
      );

      const signature = req.headers["x-paynoval-signature"] || null;
      const timestamp = req.headers["x-paynoval-signature-ts"] || null;
      const deviceId = String(req.device?._id || "");
      // Read from the header: this check runs BEFORE `idempotency()`, so that an
      // SCA refusal is never frozen under the key (the user retries with it).
      const idempotencyKey = String(
        req.headers["idempotency-key"] || req.headers["x-idempotency-key"] || ""
      ).trim();

      const signed = { userId, deviceId, idempotencyKey, body: req.body, timestamp };
      const digest = paymentDigest(signed);
      const kind = req.headers["x-paynoval-signature-kind"];

      let verdict;
      if (kind === SIGNATURE_KIND_CODE) {
        // Relu en base : le code vient d'être vérifié, l'appareil a été chargé avant.
        const given = await readPaymentCode({ Device, userId, deviceId });
        verdict = decideCodeSignature({
          deviceSigningKey,
          signature,
          timestamp,
          message: buildCodeSignedMessage(signed),
          hasLockedPrice: Boolean(req.body?.pricingId || req.body?.quoteId),
          digest,
          codeAt: given.at,
          codeDigest: given.digest,
        });
      } else {
        verdict = decideSignature({
          deviceSigningKey,
          userHasBoundDevice,
          signature,
          timestamp,
          message: buildSignedMessage(signed),
        });
      }

      req.sca = { level: verdict.level || null, code: verdict.code, paymentDigest: digest };

      if (!verdict.ok) {
        return next(createError(verdict.status, MESSAGES[verdict.code] || "Confirmation requise.", { code: verdict.code }));
      }

      return next();
    } catch (err) {
      // Fail CLOSED: an unverifiable payment does not go through.
      return next(createError(503, "Vérification de la confirmation indisponible", { code: "SCA_UNAVAILABLE" }));
    }
  };
}

module.exports = { requireTransactionSignature };
