"use strict";

/**
 * ============================================================================
 * ÉTAT DES RAILS AU DÉMARRAGE — DIRE LA VÉRITÉ, TÔT
 * ============================================================================
 *
 * `resolveProviderMode()` protège le chemin de l'argent : un rail non configuré
 * refuse de payer au lieu d'accepter. Mais il ne le fait qu'**au moment du
 * premier paiement** — c'est-à-dire devant un utilisateur.
 *
 * Ce module déplace la découverte au démarrage. C'est la même distinction
 * qu'entre `/healthz` et `/readyz` : savoir que le processus tourne ne dit pas
 * qu'il peut servir.
 *
 * DEUX SORTIES, ET ELLES NE FONT PAS LA MÊME CHOSE
 * ------------------------------------------------
 *   • `describeProviderRails()` — inventaire, ne lève jamais. Sert au journal
 *     de démarrage et à la sonde de disponibilité.
 *   • `assertProviderRails()` — lève si un rail ACTIVÉ est mal configuré. Sert
 *     au démarrage en production.
 *
 * ⚠️ « ACTIVÉ » — LE MOT QUI MANQUAIT, ET QUI A BLOQUÉ UN DÉPLOIEMENT
 * ------------------------------------------------------------------
 * Ce module exigeait que les SEPT rails soient configurés en production. Le
 * 2026-08-26, TX Core n'a pas pu démarrer sur Render : aucun contrat
 * prestataire n'étant encore signé, aucune variable `WAVE_*`, `ORANGE_*`… n'est
 * définie, et les sept rails étaient donc « cassés ».
 *
 * L'exigence était mal posée. PayNoval n'offrira jamais les sept rails à la
 * fois : un rail qu'on ne propose pas n'est pas EN PANNE, il est ÉTEINT. C'est
 * la distinction que faisait défaut, et c'est celle qu'appliquent Stripe et
 * Adyen — on ACTIVE explicitement les moyens de paiement qu'on offre.
 *
 *     PROVIDER_RAILS_ENABLED=wave,orange
 *
 *   • variable renseignée → ces rails DOIVENT être configurés, sinon le
 *     démarrage échoue. La propriété de sûreté est intégralement conservée
 *     pour les rails qu'on prétend offrir ;
 *   • variable absente → aucun rail n'est exigé. Le démarrage passe, avec un
 *     avertissement appuyé.
 *
 * ⚠️ CE N'EST PAS UN AFFAIBLISSEMENT DU CHEMIN DE L'ARGENT. `resolveProviderMode`
 * continue de REFUSER tout ordre sur un rail non configuré en production (503).
 * Un rail éteint n'accepte donc rien — il empêche simplement de démarrer un
 * service qui n'avait jamais l'intention de le proposer.
 *
 * POURQUOI L'INVENTAIRE NE S'ARRÊTE PAS AU PREMIER ÉCHEC
 * -----------------------------------------------------
 * Un démarrage qui meurt sur `ORANGE_BASE_URL manquante` fait corriger Orange,
 * redéployer, puis mourir sur MTN. Trois déploiements pour trois variables.
 * L'inventaire complet permet de tout corriger d'un coup.
 *
 * CE QUE CE MODULE NE JOURNALISE JAMAIS
 * -------------------------------------
 * Ni clé d'API, ni secret de webhook, ni URL complète — une URL de base porte
 * parfois un jeton dans son chemin. On journalise le NOM du rail, son MODE, et
 * la RAISON. Rien d'autre.
 */

const { inspectProviderMode } = require("./providerMode");
const { resolveMobileMoneyPsp } = require("./mobileMoneyPsp");
const { describeMonerails } = require("./monerails/monerailsClient");

/**
 * Qui exécute le mobile money réel, et est-il prêt ? (2026-12-14)
 *
 * Avec `MOBILE_MONEY_PSP=monerails` (défaut), les opérateurs ne sont plus
 * appelés en direct : leurs variables `<OPÉRATEUR>_*` ne disent RIEN de la
 * capacité à payer. Un opérateur est alors prêt si, et seulement si, Monerails
 * l'est : clé conforme à l'environnement (test hors production, réelle en
 * production) ET secret des rappels posé — sans ce dernier, chaque prélèvement
 * resterait en attente pour toujours, l'argent pris chez le payeur.
 */
function describeMobileMoneyExecution(env) {
  let psp;
  try {
    psp = resolveMobileMoneyPsp(env);
  } catch (err) {
    return { psp: null, error: err.message, code: err.code, monerails: null };
  }

  if (psp !== "monerails") return { psp, error: null, code: null, monerails: null };

  const monerails = describeMonerails(env);
  const ready = monerails.apiReady && monerails.webhooksReady;

  return {
    psp,
    monerails,
    error: ready
      ? null
      : !monerails.apiReady
        ? `Monerails : API ${monerails.api}`
        : `Monerails : rappels ${monerails.webhooks}`,
    code: ready ? null : !monerails.apiReady ? "MONERAILS_API_NOT_READY" : "MONERAILS_WEBHOOKS_NOT_READY",
  };
}

/**
 * Les sept rails, avec leur préfixe d'environnement.
 *
 * Cette liste doit rester alignée sur `providerSelector.js`. Elle est explicite
 * plutôt que dérivée des adapters : un adapter oublié ici doit se voir en
 * relecture, pas disparaître silencieusement de l'inventaire.
 */
const RAILS = Object.freeze([
  { rail: "mobilemoney", provider: "orange",       envPrefix: "ORANGE" },
  { rail: "mobilemoney", provider: "mtn",          envPrefix: "MTN" },
  { rail: "mobilemoney", provider: "moov",         envPrefix: "MOOV" },
  { rail: "mobilemoney", provider: "wave",         envPrefix: "WAVE" },
  { rail: "card",        provider: "visa_direct",  envPrefix: "VISA_DIRECT" },
  // ⚠️ PAS DE RAIL BANCAIRE. Retiré le 2026-08-26 : le §1 de l'architecture
  // cible dit qu'il n'y en a aucun et qu'il ne faut en créer un que si cela
  // devient explicitement nécessaire. PayNoval démarre sur trois rails —
  // interne, mobile money, cartes — et ce registre ne doit annoncer que ce
  // qui existe : c'est lui qui décide du journal de démarrage et des 503.
]);

/**
 * Quels rails prétendons-nous offrir ?
 *
 * Pure. Rend `null` — et non un ensemble vide — quand rien n'est déclaré : les
 * deux situations sont différentes. `null` veut dire « on n'exige rien » ;
 * un ensemble vide voudrait dire « on exige explicitement zéro rail », ce qui
 * n'a pas de sens et masquerait une variable mal orthographiée.
 *
 * @returns {Set<string>|null}
 */
function resolveEnabledRails(env = process.env) {
  const brut = String(env.PROVIDER_RAILS_ENABLED || "").trim();
  if (!brut) return null;

  const noms = brut
    .split(",")
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean);

  return noms.length ? new Set(noms) : null;
}

/**
 * Inventaire complet. Ne lève jamais.
 *
 * @param {object} [env] source des variables (défaut `process.env`)
 * @returns {{ rails: Array, live: Array, mocked: Array, broken: Array, ok: boolean }}
 */
function describeProviderRails(env = process.env) {
  const actives = resolveEnabledRails(env);
  const mobileMoney = describeMobileMoneyExecution(env);

  const rails = RAILS.map(({ rail, provider, envPrefix }) => {
    const baseURL = String(env[`${envPrefix}_BASE_URL`] || "").trim();

    const state =
      rail === "mobilemoney" && mobileMoney.psp !== "legacy"
        ? // Exécuté par Monerails (ou prestataire inconnu) : l'état de
          // l'opérateur EST celui de l'exécutant.
          {
            ok: !mobileMoney.error,
            mock: false,
            reason: mobileMoney.psp ? `via ${mobileMoney.psp}` : "prestataire mobile money invalide",
            error: mobileMoney.error ? { message: mobileMoney.error, code: mobileMoney.code } : null,
          }
        : inspectProviderMode({ provider, envPrefix, baseURL, env });

    /**
     * Sans liste déclarée, aucun rail n'est « activé » : on n'exige rien, et
     * `assertProviderRails` ne bloquera aucun démarrage.
     */
    const enabled = actives ? actives.has(provider) : false;

    return {
      rail,
      provider,
      envPrefix,
      enabled,
      ok: state.ok,
      mock: state.mock,
      reason: state.reason,
      // On garde le message, jamais l'objet Error complet : il porte une pile
      // qui n'apporte rien ici et alourdit les journaux structurés.
      error: state.error ? state.error.message : null,
      code: state.error ? state.error.code : null,
    };
  });

  /**
   * ⚠️ `broken` NE RETIENT QUE LES RAILS ACTIVÉS.
   *
   * Un rail éteint et non configuré est l'état NORMAL — le signaler comme cassé
   * remplirait le journal de démarrage de sept erreurs permanentes, et un
   * journal toujours rouge est un journal qu'on cesse de lire.
   */
  return {
    rails,
    enabled: rails.filter((r) => r.enabled),
    disabled: rails.filter((r) => !r.enabled),
    live: rails.filter((r) => r.ok && r.mock === false),
    mocked: rails.filter((r) => r.ok && r.mock === true),
    broken: rails.filter((r) => r.enabled && !r.ok),
    ok: rails.every((r) => !r.enabled || r.ok),
    declared: actives !== null,
    mobileMoneyPsp: mobileMoney.psp,
    monerails: mobileMoney.monerails,
  };
}

/**
 * Rend les lignes à journaliser au démarrage.
 *
 * Fonction **pure** : elle rend des chaînes, elle n'écrit pas. Le site d'appel
 * choisit son journal — et les tests n'ont rien à intercepter.
 */
function formatProviderRailsReport(report) {
  const lines = [];

  // L'exécutant du mobile money, toujours dit — sans clé ni secret.
  if (report.monerails) {
    const m = report.monerails;
    const line =
      `[providers] mobile money exécuté par Monerails (APP_ENV=${m.appEnv}) — ` +
      `API : ${m.api} ; rappels : ${m.webhooks}`;
    lines.push(m.apiReady && m.webhooksReady ? line : line.replace("[providers] ", "[providers] ⚠️  "));
  } else if (report.mobileMoneyPsp === "legacy") {
    lines.push(
      "[providers] ⚠️  MOBILE_MONEY_PSP=legacy : adaptateurs par opérateur (aucun " +
        "n'est contracté) — bascule de secours, pas un mode d'exploitation."
    );
  } else if (report.mobileMoneyPsp === null) {
    lines.push("[providers] ❌ MOBILE_MONEY_PSP invalide : aucun ordre mobile money n'est routé.");
  }

  if (report.live.length) {
    lines.push(
      `[providers] RÉELS (${report.live.length}) : ` +
        report.live.map((r) => `${r.provider}[${r.rail}]`).join(", ")
    );
  }

  if (report.mocked.length) {
    lines.push(
      `[providers] ⚠️  SIMULÉS (${report.mocked.length}) : ` +
        report.mocked.map((r) => `${r.provider}[${r.rail}]`).join(", ") +
        " — ces rails ACCEPTENT les ordres sans jamais payer."
    );
  }

  // Une cause commune (ex. Monerails non prêt pour les quatre opérateurs) se
  // dit UNE fois, avec la liste des rails touchés : un journal qui répète
  // la même erreur quatre fois est un journal qu'on cesse de lire.
  const byError = new Map();
  for (const r of report.broken) {
    const key = `${r.rail}\u0000${r.error}`;
    if (!byError.has(key)) byError.set(key, { rail: r.rail, error: r.error, providers: [] });
    byError.get(key).providers.push(r.provider);
  }
  for (const { rail, error, providers } of byError.values()) {
    lines.push(`[providers] ❌ ${providers.join(", ")}[${rail}] : ${error}`);
  }

  /**
   * ⚠️ « AUCUN RAIL DÉCLARÉ » DOIT SE DIRE, ET SE DIRE FORT.
   *
   * C'est l'état normal tant qu'aucun contrat prestataire n'est signé, mais il
   * a une conséquence que personne ne doit découvrir devant un utilisateur :
   * aucun paiement externe ne peut aboutir. Le taire ferait passer un service
   * incapable de payer pour un service en bon ordre.
   */
  if (!report.declared) {
    lines.push(
      "[providers] ⚠️  AUCUN rail activé (PROVIDER_RAILS_ENABLED absente). " +
        "Les virements internes fonctionnent ; tout paiement EXTERNE sera " +
        "refusé en 503. Déclarer les rails offerts, ex. " +
        "PROVIDER_RAILS_ENABLED=wave,orange"
    );

    return lines;
  }

  lines.push(
    `[providers] rails activés : ${report.enabled.map((r) => r.provider).join(", ") || "aucun"}`
  );

  if (!report.live.length && !report.broken.length) {
    lines.push(
      "[providers] ⚠️  AUCUN rail réel. Aucun paiement externe n'aboutira."
    );
  }

  return lines;
}

/**
 * Vérifie la configuration et lève si un rail est cassé.
 *
 * Le message rassemble TOUS les rails en défaut — voir l'en-tête du fichier.
 */
function assertProviderRails(env = process.env) {
  const report = describeProviderRails(env);

  if (!report.ok) {
    const details = report.broken
      .map((r) => `  • ${r.provider} [${r.rail}] : ${r.error}`)
      .join("\n");

    const err = new Error(
      `Configuration des rails de paiement invalide ` +
        `(${report.broken.length}/${report.rails.length}) :\n${details}`
    );
    err.code = "PROVIDER_CONFIG_INVALID";
    err.rails = report.broken.map((r) => r.provider);
    throw err;
  }

  return report;
}

module.exports = {
  describeMobileMoneyExecution,
  RAILS,
  resolveEnabledRails,
  describeProviderRails,
  formatProviderRailsReport,
  assertProviderRails,
};
