"use strict";

/**
 * Prestataire qui EXÉCUTE les ordres mobile money réels (2026-12-14).
 *
 *   - `monerails` (défaut) : un seul adaptateur pour tous les opérateurs
 *     (Orange, MTN, Moov, Wave), décision du 2026-12-14 ;
 *   - `legacy` : l'adaptateur propre à chaque opérateur (`<OPÉRATEUR>_*`),
 *     conservé comme bascule de secours.
 *
 * Valeur inconnue ⇒ REFUS (503), jamais un repli : une faute de frappe ne doit
 * pas envoyer l'argent par un autre chemin que celui qu'on croit.
 *
 * Module pur : lu par l'aiguillage (`providerSelector`) ET par le rapport de
 * démarrage (`providerConfigReport`), pour qu'ils ne puissent pas diverger.
 */

const { ProviderConfigError } = require("./providerMode");

const MOBILE_MONEY_PSPS = Object.freeze(["monerails", "legacy"]);

function resolveMobileMoneyPsp(env = process.env) {
  const raw = String(env.MOBILE_MONEY_PSP || "").trim().toLowerCase();
  if (!raw) return "monerails";
  if (MOBILE_MONEY_PSPS.includes(raw)) return raw;

  throw new ProviderConfigError(
    `MOBILE_MONEY_PSP="${raw}" inconnue (valeurs : ${MOBILE_MONEY_PSPS.join(", ")}) — ` +
      "aucun ordre mobile money n'est routé.",
    { provider: "mobilemoney", envPrefix: "MOBILE_MONEY_PSP", code: "MOBILE_MONEY_PSP_INVALID" }
  );
}

module.exports = { MOBILE_MONEY_PSPS, resolveMobileMoneyPsp };
