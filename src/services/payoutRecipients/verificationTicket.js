"use strict";

/**
 * ============================================================================
 * TICKET DE VÉRIFICATION DU TITULAIRE (2026-12-13, choix de l'utilisateur)
 * ============================================================================
 *
 * Modèle de la « vérification du bénéficiaire » (Confirmation of Payee au
 * Royaume-Uni, Verification of Payee en zone SEPA depuis 2025, Revolut,
 * Wise) : le nom est vérifié UNE fois, quand l'expéditeur saisit le numéro ;
 * le paiement porte ensuite le résultat de CETTE vérification. Sans ticket,
 * Tx-Core revérifiait à l'initiation : un second appel à l'opérateur, jusqu'à
 * 5 s de plus à l'envoi, hors du plafond de consultations par compte — et un
 * résultat appliqué qui pouvait différer de celui montré à l'expéditeur.
 *
 * Le ticket est SIGNÉ par Tx-Core (HMAC-SHA256) et LIÉ à :
 *   compte (identifiant) + rail + opérateur canonique + numéro E.164 + issue
 *   + date d'expiration (15 minutes).
 * Il ne contient AUCUNE donnée personnelle : seuls l'issue et l'expiration y
 * sont lisibles (`v1.<ISSUE>.<expiration ms>.<signature>`), le compte et le
 * numéro ne sont que dans la signature. Un ticket pour un autre numéro, un
 * autre opérateur ou un autre compte, expiré ou falsifié n'est PAS retenu :
 * l'initiation revérifie alors elle-même (comptée dans le plafond).
 *
 * Clé : dérivée par HKDF-SHA256 de `HMAC_SECRET` (secret propre à Tx-Core,
 * déjà obligatoire), avec une étiquette dédiée — séparation de domaine :
 * aucune autre signature du service ne peut servir de ticket, et
 * inversement. Sans secret, aucun ticket n'est émis ni accepté (annoncé au
 * démarrage) : l'initiation revérifie toujours.
 *
 * Module PUR : aucune entrée-sortie, horloge et clé passées par l'appelant.
 */

const crypto = require("node:crypto");

const TICKET_VERSION = "v1";
const TICKET_TTL_MS = 15 * 60 * 1000;
/** Tolérance d'horloge entre instances, pour refuser une expiration trop lointaine. */
const CLOCK_SKEW_MS = 60 * 1000;
const MAX_TICKET_LENGTH = 128;

const HKDF_SALT = "paynoval/tx-core";
const HKDF_INFO = "paynoval/tx-core/recipient-verification-ticket/v1";

const TICKET_OUTCOMES = Object.freeze({
  FOUND: "FOUND",
  NOT_FOUND: "NOT_FOUND",
  UNSUPPORTED: "UNSUPPORTED",
  UNAVAILABLE: "UNAVAILABLE",
});

/** Pourquoi un ticket n'est pas retenu (journalisé, jamais montré au client). */
const TICKET_REJECTIONS = Object.freeze({
  DISABLED: "TICKET_DISABLED",
  ABSENT: "TICKET_ABSENT",
  MALFORMED: "TICKET_MALFORMED",
  MISMATCH: "TICKET_MISMATCH",
  EXPIRED: "TICKET_EXPIRED",
});

const TICKET_PATTERN = /^v1\.(FOUND|NOT_FOUND|UNSUPPORTED|UNAVAILABLE)\.(\d{13})\.([A-Za-z0-9_-]{43})$/;

/** Clé de 32 octets dérivée du secret, ou `null` sans secret (tickets inactifs). */
function deriveTicketKey(secret) {
  const material = String(secret || "").trim();
  if (!material) return null;

  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(material, "utf8"),
      Buffer.from(HKDF_SALT, "utf8"),
      Buffer.from(HKDF_INFO, "utf8"),
      32
    )
  );
}

/** Ce que la signature couvre. Aucun champ ne peut contenir de saut de ligne. */
function bindingString({ userId, rail, provider, phoneE164, outcome, expiresAt }) {
  return [TICKET_VERSION, userId, rail, provider, phoneE164, outcome, String(expiresAt)].join("\n");
}

function sign(key, binding) {
  return crypto.createHmac("sha256", key).update(binding, "utf8").digest("base64url");
}

const cleanPart = (value) => {
  const s = String(value ?? "").trim();
  return s && !/[\r\n]/.test(s) ? s : "";
};

/** Issue d'une réponse de vérification, ou `null` si elle ne mérite pas de ticket. */
function outcomeFromResponse(response) {
  if (response?.verified === true && typeof response.holderNameMasked === "string" && response.holderNameMasked) {
    return TICKET_OUTCOMES.FOUND;
  }
  const refusals = [TICKET_OUTCOMES.NOT_FOUND, TICKET_OUTCOMES.UNSUPPORTED, TICKET_OUTCOMES.UNAVAILABLE];
  if (response?.verified === false && refusals.includes(response.reason)) return response.reason;
  return null;
}

/**
 * Émet un ticket. Rend `null` (aucun ticket) sans clé, sans issue reconnue
 * ou avec une liaison incomplète : jamais un ticket au contenu deviné.
 */
function issueTicket({ key, userId, rail, provider, phoneE164, outcome, now = Date.now(), ttlMs = TICKET_TTL_MS }) {
  if (!key) return null;
  if (!Object.prototype.hasOwnProperty.call(TICKET_OUTCOMES, outcome)) return null;

  const parts = { userId: cleanPart(userId), rail: cleanPart(rail), provider: cleanPart(provider), phoneE164: cleanPart(phoneE164) };
  if (!parts.userId || !parts.rail || !parts.provider || !/^\+\d{8,15}$/.test(parts.phoneE164)) return null;

  const expiresAt = Math.floor(now + ttlMs);
  const mac = sign(key, bindingString({ ...parts, outcome, expiresAt }));
  return `${TICKET_VERSION}.${outcome}.${expiresAt}.${mac}`;
}

/**
 * Lit un ticket pour CETTE initiation (compte, rail, opérateur, numéro).
 * `{ valid: true, outcome }` ou `{ valid: false, reason }`.
 */
function readTicket({ key, ticket, userId, rail, provider, phoneE164, now = Date.now() }) {
  if (!key) return { valid: false, reason: TICKET_REJECTIONS.DISABLED };
  if (ticket === undefined || ticket === null || ticket === "") {
    return { valid: false, reason: TICKET_REJECTIONS.ABSENT };
  }
  if (typeof ticket !== "string" || ticket.length > MAX_TICKET_LENGTH) {
    return { valid: false, reason: TICKET_REJECTIONS.MALFORMED };
  }

  const match = TICKET_PATTERN.exec(ticket);
  if (!match) return { valid: false, reason: TICKET_REJECTIONS.MALFORMED };

  const [, outcome, expiresRaw, mac] = match;
  const expiresAt = Number(expiresRaw);

  const expected = sign(
    key,
    bindingString({
      userId: cleanPart(userId),
      rail: cleanPart(rail),
      provider: cleanPart(provider),
      phoneE164: cleanPart(phoneE164),
      outcome,
      expiresAt,
    })
  );

  // Comparaison en temps constant : les deux chaînes font 43 caractères (motif).
  if (!crypto.timingSafeEqual(Buffer.from(mac, "utf8"), Buffer.from(expected, "utf8"))) {
    return { valid: false, reason: TICKET_REJECTIONS.MISMATCH };
  }

  if (expiresAt <= now) return { valid: false, reason: TICKET_REJECTIONS.EXPIRED };
  // Une expiration plus lointaine que la durée de vie n'a pas été émise ici.
  if (expiresAt > now + TICKET_TTL_MS + CLOCK_SKEW_MS) return { valid: false, reason: TICKET_REJECTIONS.MALFORMED };

  return { valid: true, outcome };
}

let cachedKey;
/** Clé du processus, dérivée une fois de `HMAC_SECRET`. */
function processTicketKey(env = process.env) {
  if (env !== process.env) return deriveTicketKey(env.HMAC_SECRET);
  if (cachedKey === undefined) cachedKey = deriveTicketKey(env.HMAC_SECRET);
  return cachedKey;
}

/** Règle B.6 : l'état des tickets, avec sa conséquence. */
function describeTicketReadiness(env = process.env) {
  return processTicketKey(env)
    ? "[name-lookup] Tickets de vérification ACTIFS (clé dérivée de HMAC_SECRET, 15 min) : un transfert porte le résultat montré à l'expéditeur, sans second appel à l'opérateur."
    : "[name-lookup] ⚠️ Tickets de vérification INACTIFS (HMAC_SECRET absent) — CONSÉQUENCE : chaque transfert vers un mobile money revérifie le numéro à l'envoi, compté dans le plafond de consultations.";
}

module.exports = {
  TICKET_VERSION,
  TICKET_TTL_MS,
  MAX_TICKET_LENGTH,
  TICKET_OUTCOMES,
  TICKET_REJECTIONS,
  deriveTicketKey,
  outcomeFromResponse,
  issueTicket,
  readTicket,
  processTicketKey,
  describeTicketReadiness,
};
