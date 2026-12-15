"use strict";

/**
 * Action suivante d'un ordre prestataire — la forme du `next_action` de Stripe
 * (`{ type: "redirect_to_url", redirect_to_url: { url } }`).
 *
 * Liste blanche stricte : seuls le type connu et un CHEMIN relatif propre à
 * PayNoval passent. Une URL absolue, un schéma, un chemin hors de
 * `/api/v1/sandbox/3ds/` sont écartés — la réponse ne doit jamais devenir un
 * redirecteur ouvert vers un site tiers.
 *
 * Fonction pure.
 */

const ALLOWED_PATH = /^\/api\/v1\/sandbox\/3ds\/[A-Za-z0-9_-]{16,128}$/;

function sanitizeNextAction(nextAction) {
  if (!nextAction || nextAction.type !== "redirect_to_url") return null;

  const path = nextAction.redirectToUrl?.path;
  if (typeof path !== "string" || !ALLOWED_PATH.test(path)) return null;

  return { type: "redirect_to_url", redirectToUrl: { path } };
}

/**
 * Consigne au payeur d'un encaissement MOBILE MONEY (2026-12-14) — second
 * filtre, après celui de l'adaptateur (`monerailsRules.sanitizeCollectionNextAction`).
 *
 * Table CLOSE de types, champs nommés seulement, jamais le texte libre du
 * prestataire :
 *   - `mobile_money_approval` : valider sur le téléphone (code USSD de secours) ;
 *   - `mobile_money_otp`      : saisir le code reçu (`POST …/payer-code`) ;
 *   - `mobile_money_redirect` : page https de l'opérateur ;
 *   - `mobile_money_redirect_unavailable` : page attendue mais refusée.
 * Tout autre contenu ⇒ `null`.
 */
const MOBILE_MONEY_TYPES = new Set([
  "mobile_money_approval",
  "mobile_money_otp",
  "mobile_money_redirect",
  "mobile_money_redirect_unavailable",
]);
const USSD_CODE = /^[*#0-9]{2,32}$/;

function sanitizeMobileMoneyNextAction(nextAction) {
  if (!nextAction || typeof nextAction !== "object" || !MOBILE_MONEY_TYPES.has(nextAction.type)) {
    return null;
  }

  const { type } = nextAction;

  if (type === "mobile_money_redirect") {
    let url;
    try {
      url = new URL(String(nextAction.url || ""));
    } catch {
      return { type: "mobile_money_redirect_unavailable" };
    }
    if (url.protocol !== "https:" || url.username || url.password || url.href.length > 2048) {
      return { type: "mobile_money_redirect_unavailable" };
    }
    return { type, url: url.href };
  }

  if (type === "mobile_money_redirect_unavailable") return { type };

  const ussd = String(nextAction.ussdCode ?? "").trim();
  return { type, ussdCode: USSD_CODE.test(ussd) ? ussd : null };
}

module.exports = { sanitizeNextAction, sanitizeMobileMoneyNextAction };
