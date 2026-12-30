"use strict";

/**
 * ============================================================================
 * RÉCLAMATION D'UN TRANSFERT PAR SON DESTINATAIRE — RÈGLES PURES (2026-11-04)
 * ============================================================================
 *
 * Décision de l'utilisateur : tout transfert vers un tiers passe par la
 * question de sécurité. Pour un destinataire SANS compte PayNoval (portefeuille
 * mobile money, carte), il la reçoit comme PayPal le fait pour un paiement à
 * un non-client : l'argent reste RÉSERVÉ chez l'expéditeur, le destinataire
 * reçoit par SMS un lien à usage unique, et il doit fournir DEUX preuves :
 *
 *   1. la POSSESSION du numéro : un code à usage unique envoyé par SMS ;
 *   2. la CONNAISSANCE : la réponse à la question fixée par l'expéditeur.
 *
 * Connaître la réponse ne suffit plus (la faiblesse de la question seule de
 * Western Union : l'escroc se la fait dicter) ; posséder le téléphone non
 * plus. Le versement ne part chez le prestataire qu'après les deux.
 *
 * Module PUR : aucune base, aucun réseau, horloge et aléa injectables.
 */

const crypto = require("crypto");

/**
 * Essais (réponse ou code faux) avant blocage du lien : TROIS (décision de
 * l'utilisateur du 2026-11-04, au lieu de cinq). C'est le réglage courant des
 * banques pour un code à usage unique ; ici il faut les DEUX bonnes preuves,
 * trois échecs suffisent à un vrai destinataire.
 */
const MAX_FAILED_ATTEMPTS = 3;

/** Durée de vie d'un code SMS. */
const OTP_TTL_MS = 10 * 60 * 1000;

/** Délai minimal entre deux envois de code au même numéro. */
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;

/** Envois de code au plus, pour un lien. */
const MAX_OTP_SENDS = 5;

/** Renvois du LIEN par l'expéditeur (2026-12-16) : 3 au plus, une minute d'écart. */
const MAX_LINK_RESENDS = 3;
const LINK_RESEND_COOLDOWN_MS = 60 * 1000;

/** Renvois de l'expéditeur et de l'équipe (2026-12-30) : deux compteurs, la même limite, le même écart d'une minute. */
const RESEND_COUNTERS = Object.freeze({ sender: "linkResendCount", staff: "staffResendCount" });

/** Un renvoi du lien est-il permis maintenant ? */
function linkResendBlocker({ claim, now = Date.now(), by = "sender" }) {
  if (Number(claim?.[RESEND_COUNTERS[by]] || 0) >= MAX_LINK_RESENDS) return "LINK_RESEND_LIMIT";
  const last = claim?.linkLastResentAt ? new Date(claim.linkLastResentAt).getTime() : 0;
  if (last && now - last < LINK_RESEND_COOLDOWN_MS) return "LINK_RESEND_COOLDOWN";
  return null;
}

const OTP_LENGTH = 6;

const CLAIM_STATUSES = Object.freeze({
  OPEN: "open",
  CLAIMED: "claimed",
  REFUSED: "refused",
  LOCKED: "locked",
});

const TOKEN_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN_LENGTH = 16;

/**
 * Jeton du lien : 16 lettres et chiffres (2026-12-27, lien plus court demandé
 * par l'utilisateur), soit 95 bits d'aléa ; jamais de tiret, qu'une application
 * de SMS peut laisser hors du lien.
 */
const TOKEN_RE = /^[A-Za-z0-9]{16}$/;

function newClaimToken(randomInt = crypto.randomInt) {
  return Array.from({ length: TOKEN_LENGTH }, () => TOKEN_ALPHABET[randomInt(TOKEN_ALPHABET.length)]).join("");
}

/**
 * Empreinte stockée du jeton. Seule l'empreinte est en base : une lecture de
 * la collection ne donne aucun lien utilisable. SHA-256 suffit ici, le jeton
 * portant 95 bits d'aléa (rien à deviner, contrairement à un mot de passe).
 */
function hashClaimToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function isWellFormedToken(token) {
  return TOKEN_RE.test(String(token || ""));
}

/** Code SMS à six chiffres, tiré par un générateur cryptographique. */
function newOtp(randomInt = crypto.randomInt) {
  return String(randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, "0");
}

function isWellFormedOtp(otp) {
  return new RegExp(`^\\d{${OTP_LENGTH}}$`).test(String(otp || ""));
}

/**
 * E.164 générique : `+`, indicatif, 8 à 15 chiffres en tout. Sert au numéro
 * du destinataire d'une CARTE (Europe, Amérique), que la table africaine de
 * `utils/phone.js` ne couvre pas.
 */
function normalizeE164(raw) {
  const compact = String(raw || "").replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{7,14}$/.test(compact) ? compact : null;
}

function phoneLast4(e164) {
  const digits = String(e164 || "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : "";
}

/**
 * Ce qui empêche d'agir sur un lien, ou `null`. Une transaction qui n'est plus
 * en attente (annulée, expirée, déjà versée) ferme le lien quel que soit son
 * état propre : la réclamation n'a jamais le dernier mot sur l'argent.
 */
function claimBlocker({ claim, txStatus, now = Date.now() }) {
  if (!claim) return "CLAIM_NOT_FOUND";
  if (claim.status === CLAIM_STATUSES.CLAIMED) return "CLAIM_ALREADY_USED";
  if (claim.status === CLAIM_STATUSES.REFUSED) return "CLAIM_REFUSED";
  if (claim.status === CLAIM_STATUSES.LOCKED) return "CLAIM_LOCKED";
  if (claim.expiresAt && new Date(claim.expiresAt).getTime() <= now) return "CLAIM_EXPIRED";
  if (txStatus === "pending_review") return "CLAIM_UNDER_REVIEW";
  if (txStatus !== "pending") return "CLAIM_CLOSED";
  return null;
}

/** Un nouvel envoi de code est-il permis maintenant ? */
function otpSendBlocker({ claim, now = Date.now() }) {
  if (Number(claim?.otpSendCount || 0) >= MAX_OTP_SENDS) return "OTP_SEND_LIMIT";
  const last = claim?.otpLastSentAt ? new Date(claim.otpLastSentAt).getTime() : 0;
  if (last && now - last < OTP_RESEND_COOLDOWN_MS) return "OTP_COOLDOWN";
  return null;
}

/** Le code fourni est-il encore valable (sans le comparer) ? */
function otpExpired({ claim, now = Date.now() }) {
  if (!claim?.otpHash || !claim?.otpExpiresAt) return true;
  return new Date(claim.otpExpiresAt).getTime() <= now;
}

/** Essais restants après un échec de plus. */
function remainingAfterFailure(failedAttempts) {
  return Math.max(0, MAX_FAILED_ATTEMPTS - (Number(failedAttempts || 0) + 1));
}

/** Prénom seul de l'expéditeur : assez pour reconnaître, rien de plus. */
function firstNameOf(fullName) {
  const first = String(fullName || "").trim().split(/\s+/)[0] || "";
  return first.slice(0, 40);
}

/** Messages présentés au destinataire, un par refus. */
const CLAIM_MESSAGES = Object.freeze({
  CLAIM_NOT_FOUND: "Ce lien n’est pas valide.",
  CLAIM_ALREADY_USED: "Ce transfert a déjà été reçu.",
  CLAIM_REFUSED: "Ce transfert a été refusé.",
  CLAIM_LOCKED: "Trop d’essais : ce lien est bloqué. L’expéditeur a été prévenu.",
  CLAIM_EXPIRED: "Ce lien a expiré.",
  // Ni « revue » ni « vérification » : le destinataire n'a pas à l'apprendre.
  CLAIM_UNDER_REVIEW: "Ce transfert n’est pas encore disponible. Réessayez plus tard.",
  CLAIM_CLOSED: "Ce transfert n’est plus disponible.",
  OTP_SEND_LIMIT: "Trop de codes envoyés pour ce lien.",
  OTP_COOLDOWN: "Patientez une minute avant de demander un nouveau code.",
  OTP_REQUIRED: "Demandez d’abord le code reçu par SMS.",
  CLAIM_PROOF_INVALID: "Réponse ou code incorrect.",
  CLAIM_BUSY: "Une vérification est déjà en cours. Réessayez dans un instant.",
  IDENTITY_PROOFS_REQUIRED: "Saisissez d'abord le code reçu par SMS et la réponse.",
  LINK_RESEND_LIMIT: "Le lien a déjà été renvoyé plusieurs fois. Vous pouvez annuler le transfert.",
  LINK_RESEND_COOLDOWN: "Patientez une minute avant de renvoyer le lien.",
  LINK_SMS_FAILED: "Le SMS n'a pas pu être envoyé. Réessayez dans quelques minutes.",
  IDENTITY_NOT_REQUIRED: "Aucune vérification d'identité n'est demandée pour ce transfert.",
  IDENTITY_UNAVAILABLE: "Vérification d'identité momentanément indisponible. Réessayez dans quelques minutes.",
  IDENTITY_REJECTED: "Votre identité n'a pas pu être vérifiée : ce transfert ne peut pas vous être versé. L'expéditeur a été prévenu.",
});

const CLAIM_HTTP_STATUS = Object.freeze({
  CLAIM_NOT_FOUND: 404,
  CLAIM_ALREADY_USED: 409,
  CLAIM_REFUSED: 409,
  CLAIM_LOCKED: 423,
  CLAIM_EXPIRED: 410,
  CLAIM_UNDER_REVIEW: 409,
  CLAIM_CLOSED: 410,
  OTP_SEND_LIMIT: 429,
  OTP_COOLDOWN: 429,
  OTP_REQUIRED: 400,
  CLAIM_PROOF_INVALID: 401,
  CLAIM_BUSY: 409,
  IDENTITY_PROOFS_REQUIRED: 400,
  LINK_RESEND_LIMIT: 429,
  LINK_RESEND_COOLDOWN: 429,
  LINK_SMS_FAILED: 503,
  IDENTITY_NOT_REQUIRED: 409,
  IDENTITY_UNAVAILABLE: 503,
  IDENTITY_REJECTED: 423,
});

/**
 * Le SMS n'est-il CERTAINEMENT pas parti ? Refus formel seulement (réglage
 * absent, numéro refusé, code d'erreur de l'opérateur). Un délai dépassé, une
 * demande déjà en cours (408, 409) ou une panne en route reste un doute : le SMS
 * a pu partir.
 */
const SMS_REFUSALS =
  /^(TWILIO_\d+|TWILIO_NOT_CONFIGURED|TWILIO_SENDER_MISSING|TWILIO_CLIENT_INIT_FAILED|INVALID_[A-Z_]+|SANDBOX_[A-Z_]+|CLAIM_SMS_UNCONFIGURED|CLAIM_LINK_BASE_URL_MISSING|CLAIM_SMS_HTTP_4(?!0[89])\d\d)$/;

function smsSurelyNotSent(reason) {
  return SMS_REFUSALS.test(String(reason || ""));
}

/** Au-delà, un lien sans trace d'envoi est tenu pour non parti. */
const LINK_SMS_GRACE_MS = 60 * 1000;

/**
 * Ce que l'EXPÉDITEUR doit savoir du lien : `sent` vrai, faux, ou `null` tant
 * que l'envoi est en cours. Jamais le numéro entier.
 */
function claimLinkView({ claim, now = Date.now() }) {
  if (!claim || claim.mode === "sandbox" || claim.status !== CLAIM_STATUSES.OPEN) return null;
  const age = now - new Date(claim.createdAt || 0).getTime();
  const failed = Boolean(claim.linkSmsFailedAt) || (!claim.linkSmsSentAt && age > LINK_SMS_GRACE_MS);
  return {
    sent: failed ? false : claim.linkSmsSentAt ? true : null,
    phoneLast4: claim.recipientPhoneLast4 || null,
    resendsLeft: Math.max(0, MAX_LINK_RESENDS - Number(claim.linkResendCount || 0)),
  };
}

module.exports = {
  RESEND_COUNTERS,
  claimLinkView,
  LINK_SMS_GRACE_MS,
  MAX_LINK_RESENDS,
  LINK_RESEND_COOLDOWN_MS,
  smsSurelyNotSent,
  linkResendBlocker,
  MAX_FAILED_ATTEMPTS,
  OTP_TTL_MS,
  OTP_RESEND_COOLDOWN_MS,
  MAX_OTP_SENDS,
  OTP_LENGTH,
  CLAIM_STATUSES,
  CLAIM_MESSAGES,
  CLAIM_HTTP_STATUS,
  newClaimToken,
  hashClaimToken,
  isWellFormedToken,
  newOtp,
  isWellFormedOtp,
  normalizeE164,
  phoneLast4,
  claimBlocker,
  otpSendBlocker,
  otpExpired,
  remainingAfterFailure,
  firstNameOf,
};
