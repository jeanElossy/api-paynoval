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

const INTERAC_FLOWS = Object.freeze(["PAYNOVAL_TO_INTERAC_PAYOUT", "INTERAC_COLLECTION_TO_PAYNOVAL"]);

module.exports = { interacContactOf, INTERAC_FLOWS };
