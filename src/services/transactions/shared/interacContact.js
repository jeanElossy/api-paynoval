"use strict";

/**
 * Coordonnées Interac d'un client (2026-12-16) — PUR.
 *
 * Interac sert le DÉPÔT et le RETRAIT vers SOI : les coordonnées sont celles du
 * PROFIL, VÉRIFIÉES (e-mail et / ou téléphone), lues par le serveur. Jamais une
 * adresse fournie dans le corps de la requête : une app modifiée ne peut pas
 * faire verser l'argent d'un compte vers les coordonnées de quelqu'un d'autre.
 * Aucune coordonnée vérifiée ⇒ refus avant toute réservation.
 */

const createError = require("http-errors");

function isVerified(user, kind) {
  if (kind === "email") return user?.emailVerified === true || user?.isEmailVerified === true;
  return user?.phoneVerified === true || user?.isPhoneVerified === true;
}

function interacContactOf(user = {}) {
  const email = isVerified(user, "email") ? String(user.email || "").trim().toLowerCase() : "";
  const phoneRaw = isVerified(user, "phone") ? String(user.phone || user.phoneNumber || "").trim() : "";
  const phone = /^\+[1-9]\d{7,14}$/.test(phoneRaw) ? phoneRaw : "";

  if (!email && !phone) {
    throw createError(409, "Vérifiez votre e-mail ou votre téléphone pour utiliser Interac.", {
      code: "INTERAC_CONTACT_MISSING",
    });
  }
  return { email: email || null, phone: phone || null };
}

const EMAIL = /^[^\s@<>]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;
const CA_PHONE = /^\+1[2-9]\d{9}$/;

/**
 * Destinataire d'un virement Interac à un TIERS (2026-12-16) — champs NOMMÉS
 * de `body.interacRecipient` seulement (liste fermée) : nom (2 à 80, une
 * lettre) + e-mail OU téléphone canadien (+1). Interac prévient et authentifie
 * le bénéficiaire (question de sécurité ou dépôt automatique) ; il dépose sur
 * son compte bancaire canadien. Invalide ⇒ refus avant toute réservation.
 */
function interacRecipientOf(body = {}) {
  const r = body?.interacRecipient && typeof body.interacRecipient === "object" ? body.interacRecipient : {};
  const name = String(r.name || "").replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim();
  const email = String(r.email || "").trim().toLowerCase();
  const phone = String(r.phone || "").replace(/[\s().-]/g, "").trim();

  const nameOk = name.length >= 2 && name.length <= 80 && /\p{L}/u.test(name);
  const emailOk = email ? EMAIL.test(email) : false;
  const phoneOk = phone ? CA_PHONE.test(phone) : false;

  if (!nameOk || (!emailOk && !phoneOk) || (email && !emailOk) || (phone && !phoneOk)) {
    throw createError(400, "Indiquez le nom complet du bénéficiaire et son e-mail ou son numéro canadien.", {
      code: "INTERAC_RECIPIENT_INVALID",
    });
  }
  return { name, email: emailOk ? email : null, phone: phoneOk ? phone : null, thirdParty: true };
}

const INTERAC_FLOWS = Object.freeze(["PAYNOVAL_TO_INTERAC_PAYOUT", "INTERAC_COLLECTION_TO_PAYNOVAL"]);

module.exports = { interacContactOf, interacRecipientOf, INTERAC_FLOWS };
