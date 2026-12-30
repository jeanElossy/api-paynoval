"use strict";

/**
 * EMPREINTE DU NUMÉRO D'UN PAYEUR INVITÉ (2026-12-30).
 *
 * Un encaissement ne garde que les 4 derniers chiffres du numéro. C'était aussi
 * le seul contrôle d'un remboursement : l'argent pouvait partir vers n'importe
 * quel numéro finissant pareil. L'empreinte (HMAC, clé dérivée de `JWT_SECRET`)
 * permet de comparer le numéro ENTIER sans l'enregistrer.
 */

const crypto = require("crypto");

const VERSION = "v1";

function digitsOf(phone) {
  return String(phone ?? "").replace(/\D/g, "").replace(/^00/, "");
}

function deriveKey(secret) {
  const material = String(secret || "").trim();
  if (!material) return null;
  return Buffer.from(crypto.hkdfSync("sha256", material, "paynoval/tx-core", "paynoval/tx-core/payer-phone/v1", 32));
}

/** Désigne la clé sans la révéler : un secret changé se reconnaît. */
const keyIdOf = (key) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);

function phoneFingerprint(phone, secret = process.env.JWT_SECRET) {
  const digits = digitsOf(phone);
  const key = deriveKey(secret);
  if (!digits || !key) return "";
  return `${VERSION}.${keyIdOf(key)}.${crypto.createHmac("sha256", key).update(digits).digest("hex")}`;
}

/**
 * `true` même numéro, `false` autre numéro, `null` comparaison impossible
 * (document antérieur, ou empreinte faite avec un ancien secret).
 */
function matchesPhone(stored, phone, secret = process.env.JWT_SECRET) {
  const current = phoneFingerprint(phone, secret);
  const [version, keyId] = String(stored || "").split(".");
  if (!current || version !== VERSION || keyId !== current.split(".")[1]) return null;
  return stored === current;
}

module.exports = { phoneFingerprint, matchesPhone };
