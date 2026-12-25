"use strict";

/**
 * DATE D'ÉMISSION D'UN JETON, À LA MILLISECONDE (2026-12-24).
 *
 * Le défaut : `iat` est en secondes entières (norme JWT), une révocation en
 * millisecondes. Un jeton émis dans la MÊME seconde qu'une déconnexion lui
 * survivait jusqu'à son expiration, au backend comme dans Tx-Core. Arrondir
 * dans l'autre sens aurait refusé une reconnexion immédiate : il manquait la
 * précision, pas une marge.
 *
 * Copie à l'octet près dans `paynoval-backend/utils/`, `api-paynoval/src/utils/`
 * et `api-gateway/src/utils/` : si les règles divergent, un service refuse un
 * jeton que l'autre accepte.
 * L'empreinte est vérifiée par le test de chaque dépôt.
 */

/** À joindre au contenu d'un jeton d'accès : les deux dates viennent du même instant. */
function issueClaims(now = Date.now()) {
  return { iat: Math.floor(now / 1000), iatMs: now };
}

/**
 * Émission en millisecondes, ou `null` si le jeton n'est pas daté. Un jeton
 * d'avant `iatMs` vaut le DÉBUT de sa seconde : dans le doute, il est refusé.
 */
function issuedAtMs(payload) {
  const iat = payload?.iat;
  if (typeof iat !== "number" || !Number.isFinite(iat)) return null;
  const start = iat * 1000;
  const exact = payload.iatMs;
  return Number.isInteger(exact) && exact >= start && exact < start + 1000 ? exact : start;
}

/** Ce jeton a-t-il été émis avant cette coupure ? Une date illisible refuse. */
function issuedBefore(payload, cut) {
  if (!cut) return false;
  const limit = new Date(cut).getTime();
  const issued = issuedAtMs(payload);
  return !Number.isFinite(limit) || issued === null || issued < limit;
}

/**
 * Ce jeton est-il une SESSION ? Un jeton signé par notre clé mais émis pour autre
 * chose (`typ` : défi 2FA ; `purpose` : ré-authentification) n'ouvre rien. Sans
 * ce contrôle, le défi remis après le mot de passe valait une session complète,
 * donc la double authentification se contournait (test d'intrusion, 2026-12-24).
 */
function isSessionToken(payload) {
  if (!payload || typeof payload !== "object") return false;
  return (payload.typ === undefined || payload.typ === "access") && payload.purpose === undefined;
}

module.exports = { issueClaims, issuedAtMs, issuedBefore, isSessionToken };
