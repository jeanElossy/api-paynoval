"use strict";

/**
 * ============================================================================
 * NOM DU TITULAIRE CHEZ L'OPÉRATEUR — LA FORME DE L'APPEL RÉEL (2026-12-12)
 * ============================================================================
 *
 * Capacité `lookupAccountName({ phoneE164 })` des adaptateurs mobile money.
 * Elle répond, sous une forme NORMALISÉE, l'une de ces quatre choses :
 *
 *   { supported: false }                                   capacité inactive
 *   { supported: true, outcome: "FOUND", holder }          nom connu
 *   { supported: true, outcome: "NOT_FOUND" }              numéro sans titulaire
 *   { supported: true, outcome: "UNAVAILABLE" }            l'opérateur n'a pas pu répondre
 *
 * ═══ INACTIVE TANT QUE L'OPÉRATEUR N'EST PAS CONTRACTÉ ════════════════════
 *
 * Au 2026-12-12, AUCUN opérateur n'est ouvert (prestataires en négociation).
 * La capacité rend donc `{ supported: false }` partout : l'expéditeur voit
 * « nom non vérifiable — vérifiez le numéro ». Jamais un nom fabriqué, jamais
 * un « vérifié » supposé — y compris en mode `<OPÉRATEUR>_MOCK`, qui sert au
 * développement des VERSEMENTS : un faux nom montré à un vrai compte serait
 * pire que pas de nom du tout. La simulation (comptes `sandbox`) a son propre
 * adaptateur, `providers/sandbox/sandboxAdapters.js`.
 *
 * ═══ CE QUI L'ACTIVE ═════════════════════════════════════════════════════
 *
 * Une déclaration EXPLICITE, opérateur par opérateur, le jour du contrat :
 *
 *   <PRÉFIXE>_NAME_LOOKUP_ENABLED=true      la décision d'ouvrir
 *   <PRÉFIXE>_BASE_URL, <PRÉFIXE>_API_KEY   les accès déjà utilisés par les versements
 *   <PRÉFIXE>_NAME_LOOKUP_PATH              le chemin de l'API de l'opérateur,
 *                                           avec `{msisdn}` (chiffres sans « + »)
 *   <PRÉFIXE>_NAME_LOOKUP_TIMEOUT_MS        facultatif, 5 000 ms par défaut
 *
 * Aucune n'est dans `.env.example` : `dotenv-safe` les rendrait obligatoires.
 * Une activation incomplète reste INACTIVE et le démarrage le dit
 * (`describeNameLookupReadiness`, règle B.6).
 *
 * ═══ CE QUI NE SORT JAMAIS ═══════════════════════════════════════════════
 *
 * Ni le numéro ni le nom ne sont journalisés (règle B.4) : un échec se trace
 * par l'opérateur et un code (`http_503`, `ECONNABORTED`), rien d'autre. La
 * réponse brute de l'opérateur n'est pas conservée — seuls les champs nommés
 * du titulaire en sont extraits.
 *
 * Écrit en INJECTION (`env`, `http`, `logger`) : testé sans réseau.
 */

const axios = require("axios");

const { readFlag } = require("../providerMode");
const { LOOKUP_OUTCOMES } = require("../../services/payoutRecipients/recipientNameRules");

const DEFAULT_TIMEOUT_MS = 5000;

/** Les opérateurs mobile money et leur préfixe de configuration. */
const MOBILE_MONEY_LOOKUP_PREFIXES = Object.freeze({
  orange: "ORANGE",
  mtn: "MTN",
  moov: "MOOV",
  wave: "WAVE",
});

function str(v) {
  return String(v ?? "").trim();
}

/**
 * La capacité est-elle ouverte pour cet opérateur ? Fonction PURE.
 *
 * @returns {{ active: true, baseURL, apiKey, path, timeout } |
 *           { active: false, reason: "NOT_CONTRACTED"|"MOCK"|"INCOMPLETE_CONFIG", missing?: string[] }}
 */
function resolveNameLookupConfig({ envPrefix, env = process.env }) {
  const prefix = str(envPrefix).toUpperCase();

  if (readFlag(env, `${prefix}_NAME_LOOKUP_ENABLED`) !== true) {
    return { active: false, reason: "NOT_CONTRACTED" };
  }

  if (readFlag(env, `${prefix}_MOCK`) === true) {
    return { active: false, reason: "MOCK" };
  }

  const baseURL = str(env[`${prefix}_BASE_URL`]).replace(/\/+$/, "");
  const apiKey = str(env[`${prefix}_API_KEY`]);
  const path = str(env[`${prefix}_NAME_LOOKUP_PATH`]);

  const missing = [];
  if (!baseURL) missing.push(`${prefix}_BASE_URL`);
  if (!apiKey) missing.push(`${prefix}_API_KEY`);
  if (!path || !path.includes("{msisdn}")) missing.push(`${prefix}_NAME_LOOKUP_PATH`);

  if (missing.length) return { active: false, reason: "INCOMPLETE_CONFIG", missing };

  const timeoutRaw = Number(env[`${prefix}_NAME_LOOKUP_TIMEOUT_MS`]);
  const timeout = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_TIMEOUT_MS;

  return { active: true, baseURL, apiKey, path, timeout };
}

/**
 * Les champs NOMMÉS du titulaire dans une réponse d'opérateur. Formes
 * rencontrées : `given_name` / `family_name` (API MoMo de MTN), `firstName` /
 * `lastName`, `name` / `fullName`, éventuellement sous `data` ou `holder`.
 */
function pickHolder(data) {
  const src = data && typeof data === "object" ? data.holder || data.data || data : {};

  return {
    firstName: str(src.firstName || src.given_name || src.givenName || src.first_name),
    lastName: str(src.lastName || src.family_name || src.familyName || src.last_name),
    fullName: str(src.fullName || src.full_name || src.name || src.accountName || src.account_name),
  };
}

function hasAnyName(holder) {
  return Boolean(holder.firstName || holder.lastName || holder.fullName);
}

/** L'opérateur dit-il explicitement « pas de titulaire » dans un 2xx ? */
function saysNotFound(data) {
  if (!data || typeof data !== "object") return false;
  if (data.found === false || data.exists === false) return true;
  const code = str(data.status || data.code || data.result).toUpperCase();
  return ["NOT_FOUND", "ACCOUNT_NOT_FOUND", "UNKNOWN_SUBSCRIBER", "INVALID_MSISDN"].includes(code);
}

/**
 * Fabrique la capacité d'un opérateur.
 *
 * @param {object}   p
 * @param {string}   p.provider   nom canonique (« orange »)
 * @param {string}   p.envPrefix  préfixe de configuration (« ORANGE »)
 * @param {Function} [p.getEnv]   source de configuration, lue à CHAQUE appel
 * @param {Function} [p.http]     client HTTP (axios par défaut)
 * @param {object}   [p.logger]
 */
function createAccountNameLookup({
  provider,
  envPrefix,
  getEnv = () => process.env,
  http = axios,
  logger = null,
}) {
  function log() {
    return logger || require("../../utils/logger");
  }

  function unavailable(errorCode) {
    log().warn("[name-lookup] opérateur sans réponse exploitable", { provider, errorCode });
    return { supported: true, outcome: LOOKUP_OUTCOMES.UNAVAILABLE };
  }

  return async function lookupAccountName({ phoneE164 } = {}) {
    const cfg = resolveNameLookupConfig({ envPrefix, env: getEnv() });
    if (!cfg.active) return { supported: false };

    const msisdn = str(phoneE164).replace(/^\+/, "");
    if (!/^[1-9]\d{6,14}$/.test(msisdn)) {
      // L'appelant a déjà validé le numéro : arriver ici est une faute de
      // programmation, pas une réponse de l'opérateur. On ne l'appelle pas.
      return unavailable("INVALID_MSISDN_INPUT");
    }

    let res;
    try {
      res = await http({
        method: "get",
        url: `${cfg.baseURL}${cfg.path.replace("{msisdn}", encodeURIComponent(msisdn))}`,
        headers: { Accept: "application/json", Authorization: `Bearer ${cfg.apiKey}` },
        timeout: cfg.timeout,
        validateStatus: () => true,
      });
    } catch (err) {
      return unavailable(err?.code || "TRANSPORT_ERROR");
    }

    const status = Number(res?.status);

    if (status === 404) return { supported: true, outcome: LOOKUP_OUTCOMES.NOT_FOUND };

    if (status >= 200 && status < 300) {
      const data = res?.data;
      if (saysNotFound(data)) return { supported: true, outcome: LOOKUP_OUTCOMES.NOT_FOUND };

      const holder = pickHolder(data);
      if (hasAnyName(holder)) return { supported: true, outcome: LOOKUP_OUTCOMES.FOUND, holder };

      return unavailable("EMPTY_HOLDER");
    }

    return unavailable(`http_${Number.isFinite(status) ? status : "unknown"}`);
  };
}

/**
 * État de la capacité, opérateur par opérateur, pour le journal de démarrage.
 * Ne contient que des NOMS de variables, jamais de valeurs.
 */
function describeNameLookupReadiness(env = process.env) {
  return Object.entries(MOBILE_MONEY_LOOKUP_PREFIXES).map(([provider, envPrefix]) => {
    const cfg = resolveNameLookupConfig({ envPrefix, env });
    return cfg.active
      ? { provider, active: true }
      : { provider, active: false, reason: cfg.reason, ...(cfg.missing ? { missing: cfg.missing } : {}) };
  });
}

/** Lignes de journal de démarrage, avec leur conséquence (règle B.6). */
function formatNameLookupReadiness(readiness) {
  const active = readiness.filter((r) => r.active).map((r) => r.provider);
  const incomplete = readiness.filter((r) => r.reason === "INCOMPLETE_CONFIG");
  const lines = [];

  if (!active.length) {
    lines.push(
      "[name-lookup] Vérification du nom du titulaire : AUCUN opérateur actif — CONSÉQUENCE : " +
        "l'expéditeur voit « nom non vérifiable — vérifiez le numéro » pour tout numéro réel " +
        "(les comptes de simulation reçoivent un nom fictif)."
    );
  } else {
    lines.push(`[name-lookup] Vérification du nom du titulaire active : ${active.join(", ")}.`);
  }

  for (const r of incomplete) {
    lines.push(
      `⚠️ [name-lookup] ${r.provider} : activation demandée mais configuration incomplète ` +
        `(${(r.missing || []).join(", ")}) — capacité INACTIVE pour cet opérateur.`
    );
  }

  return lines;
}

module.exports = {
  MOBILE_MONEY_LOOKUP_PREFIXES,
  DEFAULT_TIMEOUT_MS,
  resolveNameLookupConfig,
  createAccountNameLookup,
  describeNameLookupReadiness,
  formatNameLookupReadiness,
  pickHolder,
};
