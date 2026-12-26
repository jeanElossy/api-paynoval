"use strict";

/**
 * ============================================================================
 * NOM DU DESTINATAIRE D'UN VERSEMENT MOBILE MONEY (2026-12-15)
 * ============================================================================
 *
 * Le prestataire (Monerails) exige le nom du destinataire pour CHAQUE
 * versement (2 à 80 caractères). Constaté le 2026-12-15 : sans nom fourni par
 * l'app, l'initiation posait le texte de remplissage « Bénéficiaire externe »,
 * et c'est ce faux nom qui serait parti chez l'opérateur — une valeur par
 * défaut sur le chemin de l'argent (règle B.2).
 *
 * Règle, en fermeture :
 *   - RETRAIT vers son propre numéro : le nom du titulaire du compte PayNoval
 *     (vérifié par le KYC). Absent ⇒ refus, jamais un nom inventé ;
 *   - TRANSFERT vers un tiers : le nom complet saisi par l'expéditeur, tel
 *     qu'enregistré sur le compte mobile money du destinataire. Absent, trop
 *     court, trop long, sans lettre ou égal au texte de remplissage ⇒ refus
 *     AVANT toute réservation de fonds.
 *
 * Module PUR.
 */

const createError = require("http-errors");

const PLACEHOLDER_NAMES = Object.freeze(["bénéficiaire externe", "beneficiaire externe"]);
const MIN_LENGTH = 2;
const MAX_LENGTH = 80;

/** Espaces resserrés, caractères de contrôle et chevrons retirés. */
function cleanName(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isPlaceholder(name) {
  return PLACEHOLDER_NAMES.includes(cleanName(name).toLowerCase());
}

function isUsableName(name) {
  const cleaned = cleanName(name);
  return (
    cleaned.length >= MIN_LENGTH &&
    cleaned.length <= MAX_LENGTH &&
    /\p{L}/u.test(cleaned) &&
    !isPlaceholder(cleaned)
  );
}

function ownAccountName(senderUser = {}) {
  const full = cleanName(senderUser.fullName);
  if (full) return full;
  return cleanName([senderUser.firstName, senderUser.lastName].filter(Boolean).join(" "));
}

/**
 * Nom du titulaire, exigé par l'opérateur quand l'argent quitte SON numéro
 * (dépôt) ou y va (retrait). Absent ⇒ refus, jamais un nom inventé.
 */
function requireAccountHolderName(user, operationLabel) {
  const own = ownAccountName(user);
  if (!isUsableName(own)) {
    throw createError(409, `Le nom du titulaire de votre compte est incomplet : ${operationLabel} impossible. Contactez le support.`, {
      code: "ACCOUNT_NAME_MISSING",
    });
  }
  return own;
}

/**
 * @param {object} p
 * @param {"WITHDRAW"|"TRANSFER"} p.operationType
 * @param {object} p.body        corps de l'initiation
 * @param {object} p.senderUser  profil relu en base
 * @returns {string} le nom à transmettre au prestataire
 */
function resolvePayoutRecipientName({ operationType, body = {}, senderUser = {} }) {
  if (operationType === "WITHDRAW") return requireAccountHolderName(senderUser, "retrait");

  const typed = cleanName(
    body.recipientName || body.toName || body.recipientInfo?.name || body.beneficiary?.name || ""
  );

  if (!isUsableName(typed)) {
    throw createError(
      400,
      "Indiquez le nom complet du destinataire, tel qu'enregistré sur son compte mobile money.",
      { code: "RECIPIENT_NAME_REQUIRED" }
    );
  }

  return typed;
}

module.exports = {
  PLACEHOLDER_NAMES,
  cleanName,
  isPlaceholder,
  isUsableName,
  requireAccountHolderName,
  resolvePayoutRecipientName,
};
