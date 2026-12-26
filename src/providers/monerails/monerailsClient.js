"use strict";

/**
 * ============================================================================
 * MONERAILS — CLIENT HTTP ET CONFIGURATION
 * ============================================================================
 *
 * Le SEUL module qui parle au réseau Monerails. Il ne décide rien : il envoie,
 * reçoit, et classe la réponse avec `monerailsRules.classifyResponse`.
 *
 * Garanties tenues ici :
 *   - adresse FIXE (`MONERAILS_BASE_URL`), aucune redirection suivie : la clé
 *     secrète ne part jamais vers un autre hôte ;
 *   - la clé n'apparaît dans aucune erreur, aucun journal, aucun retour ;
 *   - un délai dépassé, une coupure ou un 5xx rendent INCERTAIN, jamais échoué ;
 *   - chaque objet reçu porte `livemode` et doit correspondre au monde attendu :
 *     un objet de test reçu en production (ou l'inverse) LÈVE.
 *
 * Variables (toutes facultatives pour le démarrage ; une capacité dont la
 * variable manque est refusée en 503 et annoncée au démarrage) :
 *   MONERAILS_API_KEY                 clé `mr_test_…` (hors production) ou `mr_live_…`
 *   MONERAILS_WEBHOOK_SECRET          secret `whsec_…` du point de rappel
 *   MONERAILS_WEBHOOK_SECRET_PREVIOUS ancien secret pendant une rotation
 *   MONERAILS_WEBHOOK_TOLERANCE_SEC   défaut 300, borné à [30, 600]
 *   MONERAILS_TIMEOUT_MS              défaut 15000, borné à [2000, 60000]
 *   MONERAILS_REDIRECT_HOSTS          en test : hôtes https autorisés EN PLUS de ceux connus d'office
 *   MONERAILS_TEST_PHONE_RESULT       clé de test seulement : `failure` joue un échec
 */

const axios = require("axios");
const { resolveEnvironment, ENVIRONMENTS } = require("../../services/appEnv");
const { ProviderConfigError } = require("../providerMode");
const {
  MONERAILS_BASE_URL,
  KEY_MODES,
  TEST_PHONE_NUMBERS,
  checkKeyForEnvironment,
  classifyResponse,
  OUTCOMES,
  DEFAULT_WEBHOOK_TOLERANCE_SEC,
} = require("./monerailsRules");

const PROVIDER = "monerails";

/**
 * Sites d'opérateur connus d'office : celui que Wave donne pour ouvrir son app
 * (docs.wave.com, `wave_launch_url`, relevé le 2026-12-26). La variable en AJOUTE,
 * elle n'en retire pas : son oubli bloquait tout dépôt Wave.
 */
const KNOWN_OPERATOR_HOSTS = Object.freeze(["pay.wave.com"]);

function clampInt(raw, fallback, min, max) {
  const n = Number(String(raw ?? "").trim());
  if (!String(raw ?? "").trim() || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function csv(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Configuration résolue, fonction PURE de `env`. Ne lève pas : la décision de
 * refuser appartient à l'usage (`requireApiConfig`, `requireWebhookConfig`),
 * pour qu'un rail non configuré n'empêche pas le service de démarrer.
 */
function resolveMonerailsConfig(env = process.env) {
  const { env: appEnv } = resolveEnvironment(env);
  const isProduction = appEnv === ENVIRONMENTS.PRODUCTION;
  const apiKey = String(env.MONERAILS_API_KEY || "").trim();

  return {
    appEnv,
    isProduction,
    apiKey,
    keyCheck: checkKeyForEnvironment({ apiKey, isProduction }),
    // Le monde attendu découle de l'ENVIRONNEMENT, pas de la clé : la clé est
    // contrôlée contre lui, et chaque réponse aussi.
    expectedLivemode: isProduction,
    timeoutMs: clampInt(env.MONERAILS_TIMEOUT_MS, 15000, 2000, 60000),
    webhookSecrets: [env.MONERAILS_WEBHOOK_SECRET, env.MONERAILS_WEBHOOK_SECRET_PREVIOUS]
      .map((s) => String(s || "").trim())
      .filter(Boolean),
    toleranceSec: clampInt(
      env.MONERAILS_WEBHOOK_TOLERANCE_SEC,
      DEFAULT_WEBHOOK_TOLERANCE_SEC,
      30,
      600
    ),
    redirectHosts: [...new Set([...KNOWN_OPERATOR_HOSTS, ...csv(env.MONERAILS_REDIRECT_HOSTS)])],
    // En production, la page suivie est celle que Monerails rend (`sanitizeCollectionNextAction`).
    trustReceivedPage: isProduction,
    testPhoneResult:
      String(env.MONERAILS_TEST_PHONE_RESULT || "").trim().toLowerCase() === "failure" ? "failure" : "success",
  };
}

/** Lève `ProviderConfigError` (503) si la clé ne permet pas d'appeler l'API. */
function requireApiConfig(env = process.env) {
  const cfg = resolveMonerailsConfig(env);

  if (!cfg.keyCheck.ok) {
    throw new ProviderConfigError(`Monerails indisponible : ${cfg.keyCheck.message}`, {
      provider: PROVIDER,
      envPrefix: "MONERAILS",
      code: cfg.keyCheck.code,
    });
  }

  return cfg;
}

/**
 * État pour le journal de démarrage : JAMAIS la clé ni un secret, seulement ce
 * qui est configuré et la conséquence (règle B.6).
 */
function describeMonerails(env = process.env) {
  const cfg = resolveMonerailsConfig(env);
  return {
    provider: PROVIDER,
    appEnv: cfg.appEnv,
    api: cfg.keyCheck.ok ? `prête (clé ${cfg.keyCheck.keyMode})` : `FERMÉE — ${cfg.keyCheck.code}`,
    apiReady: cfg.keyCheck.ok,
    webhooks: cfg.webhookSecrets.length
      ? `signature vérifiée (${cfg.webhookSecrets.length === 2 ? "rotation en cours" : "un secret"})`
      : "FERMÉS — MONERAILS_WEBHOOK_SECRET absent : tout rappel sera refusé en 401",
    webhooksReady: cfg.webhookSecrets.length > 0,
    redirectHosts: cfg.redirectHosts.length,
    redirectPages: cfg.trustReceivedPage
      ? "pages d'opérateur : l'adresse https rendue par Monerails est suivie, tout site nouveau est nommé au journal"
      : `pages d'opérateur autorisées : ${cfg.redirectHosts.join(", ")} (toute autre est refusée)`,
    testPhones:
      cfg.keyCheck.keyMode === KEY_MODES.TEST
        ? `numéros de TEST envoyés à la place des vrais (${Object.keys(TEST_PHONE_NUMBERS).join(", ")}), ` +
          `résultat joué : ${cfg.testPhoneResult === "failure" ? "ÉCHEC" : "réussi"} — aucun argent réel ne bouge`
        : null,
  };
}

class MonerailsModeMismatchError extends Error {
  constructor(message) {
    super(message);
    this.name = "MonerailsModeMismatchError";
    this.code = "MONERAILS_LIVEMODE_MISMATCH";
    this.status = 503;
    this.statusCode = 503;
    this.expose = false;
    this.publicMessage = "Paiement momentanément indisponible. Réessayez plus tard.";
  }
}

/**
 * Un objet reçu doit porter `livemode` ET valoir le monde attendu. Absent ⇒
 * refus : on ne présume pas le monde d'un objet financier.
 */
function assertLivemode(data, expectedLivemode) {
  if (!data || typeof data !== "object") {
    throw new MonerailsModeMismatchError("Réponse Monerails illisible.");
  }

  const items = data.object === "list" && Array.isArray(data.data) ? data.data : [data];

  for (const item of items) {
    if (!item || typeof item.livemode !== "boolean" || item.livemode !== expectedLivemode) {
      throw new MonerailsModeMismatchError(
        `Objet Monerails d'un autre monde reçu (attendu livemode=${expectedLivemode}).`
      );
    }
  }
}

/**
 * DONNÉE DE RÉFÉRENCE (liste des opérateurs, 2026-12-25) : elle ne porte pas
 * `livemode` et ne déplace aucun argent. Son absence est admise ICI seulement ;
 * présent, il doit toujours être celui du monde attendu.
 */
function assertReferenceLivemode(data, expectedLivemode) {
  if (!data || typeof data !== "object" || !Array.isArray(data.data)) {
    throw new MonerailsModeMismatchError("Liste Monerails illisible.");
  }

  for (const item of [data, ...data.data]) {
    if (item && item.livemode !== undefined && item.livemode !== expectedLivemode) {
      throw new MonerailsModeMismatchError(
        `Liste Monerails d'un autre monde reçue (attendu livemode=${expectedLivemode}).`
      );
    }
  }
}

function pickApiError(data) {
  const err = data && typeof data === "object" && data.error && typeof data.error === "object"
    ? data.error
    : null;
  if (!err) return null;
  return {
    type: typeof err.type === "string" ? err.type.slice(0, 64) : null,
    code: typeof err.code === "string" ? err.code.slice(0, 64) : null,
    // L'identifiant de requête sert au support de Monerails : on le garde.
    requestId: typeof err.request_id === "string" ? err.request_id.slice(0, 128) : null,
    param: typeof err.param === "string" ? err.param.slice(0, 64) : null,
  };
}

/**
 * Identifiant d'objet Monerails dans un CHEMIN d'URL : jeu de caractères
 * restreint, pour qu'aucune valeur reçue ne puisse réécrire le chemin.
 */
function requirePathId(id) {
  const value = String(id || "").trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    const err = new Error("Identifiant Monerails invalide.");
    err.code = "MONERAILS_ID_INVALID";
    err.status = 400;
    throw err;
  }
  return value;
}

function createMonerailsClient({ apiKey, expectedLivemode, timeoutMs, http = axios }) {
  if (typeof expectedLivemode !== "boolean") {
    throw new Error("createMonerailsClient : monde attendu (expectedLivemode) obligatoire.");
  }

  async function call({ method, path, body, idempotencyKey, query, assertWorld = assertLivemode }) {
    let res;

    try {
      res = await http.request({
        method,
        url: `${MONERAILS_BASE_URL}${path}`,
        params: query,
        data: body,
        timeout: timeoutMs,
        maxRedirects: 0,
        validateStatus: () => true,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
      });
    } catch (err) {
      // Aucune réponse : l'ordre a pu partir. Le message d'axios peut citer la
      // configuration de la requête : il n'est pas repris.
      return {
        outcome: OUTCOMES.UNCERTAIN,
        status: null,
        data: null,
        error: { code: err?.code === "ECONNABORTED" ? "TIMEOUT" : "NETWORK_ERROR" },
        replayed: false,
      };
    }

    const status = Number(res?.status);
    const data = res?.data;
    const apiError = pickApiError(data);
    const outcome = classifyResponse({ status, errorCode: apiError?.code });

    if (outcome === OUTCOMES.OK) {
      assertWorld(data, expectedLivemode);
    }

    const headers = res?.headers || {};
    const replayedHeader = String(
      (typeof headers.get === "function" ? headers.get("idempotent-replayed") : headers["idempotent-replayed"]) || ""
    ).toLowerCase();

    return {
      outcome,
      status,
      data: outcome === OUTCOMES.OK ? data : null,
      error: outcome === OUTCOMES.OK ? null : apiError || { code: `HTTP_${status}` },
      replayed: replayedHeader === "true",
    };
  }

  return Object.freeze({
    createCollection: (body, idempotencyKey) =>
      call({ method: "POST", path: "/collections", body, idempotencyKey }),

    createPayout: (body, idempotencyKey) =>
      call({ method: "POST", path: "/payouts", body, idempotencyKey }),

    retrieveCollection: (id) =>
      call({ method: "GET", path: `/collections/${requirePathId(id)}` }),

    retrievePayout: (id) => call({ method: "GET", path: `/payouts/${requirePathId(id)}` }),

    listCollectionsByReference: (clientReference) =>
      call({
        method: "GET",
        path: "/collections",
        query: { client_reference: clientReference, limit: 10 },
      }),

    listPayoutsByReference: (clientReference) =>
      call({
        method: "GET",
        path: "/payouts",
        query: { client_reference: clientReference, limit: 10 },
      }),

    authorizeCollection: (id, otp, idempotencyKey) =>
      call({
        method: "POST",
        path: `/collections/${requirePathId(id)}/authorize`,
        body: { otp },
        idempotencyKey,
      }),

    resendCollectionOtp: (id) =>
      call({ method: "POST", path: `/collections/${requirePathId(id)}/resend_otp` }),

    getBalance: () => call({ method: "GET", path: "/balance" }),

    /** Opérateurs d'un pays, avec leurs montants minimum et maximum. L'attente du client est bornée par l'adaptateur. */
    listOperators: ({ country, currency }) =>
      call({
        method: "GET",
        path: "/operators",
        query: { country, currency },
        assertWorld: assertReferenceLivemode,
      }),
  });
}

/** Client prêt à l'emploi pour l'environnement courant ; lève 503 sans clé valide. */
function getMonerailsClient({ env = process.env, http } = {}) {
  const cfg = requireApiConfig(env);
  return {
    cfg,
    client: createMonerailsClient({
      apiKey: cfg.apiKey,
      expectedLivemode: cfg.expectedLivemode,
      timeoutMs: cfg.timeoutMs,
      ...(http ? { http } : {}),
    }),
  };
}

module.exports = {
  PROVIDER,
  resolveMonerailsConfig,
  requireApiConfig,
  describeMonerails,
  MonerailsModeMismatchError,
  assertLivemode,
  createMonerailsClient,
  getMonerailsClient,
  requirePathId,
};
