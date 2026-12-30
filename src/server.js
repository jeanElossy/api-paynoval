"use strict";

/* Règle B.4 : les `console.*` contournent le logger — on les masque aussi. */
require("./utils/logRedaction").installConsoleRedaction();

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * VALIDATION DE LA CONFIGURATION — ICI, ET NULLE PART AILLEURS
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * C'est le point d'entrée du service : c'est donc lui qui décide si
 * l'environnement est acceptable. Auparavant, `src/config.js` levait au premier
 * `require`, ce qui rendait tout module en dépendant impossible à charger dans
 * un test — et a façonné l'architecture du dépôt par accident plutôt que par
 * choix (voir l'en-tête de `src/config.js`).
 *
 * Le contrôle est **plus strict qu'avant**, pas moins : il s'applique désormais
 * en développement comme en production, alors que le bloc précédent avalait
 * l'erreur hors production (`console.warn("[dotenv-safe] skipped")`). Un
 * démarrage avec une variable manquante s'arrête net et dit laquelle.
 *
 * `CONFIG_STRICT=false` est une échappatoire d'outillage — jamais pour un
 * service qui sert du trafic.
 */
const config = require("./config");

const CONFIG_STRICT =
  String(process.env.CONFIG_STRICT ?? "true").toLowerCase() !== "false";

try {
  config.load({ strict: CONFIG_STRICT });
} catch (err) {
  console.error(`❌ ${err.message}`);
  process.exit(1);
}

if (!process.env.LOG_LEVEL) process.env.LOG_LEVEL = "info";
if (process.env.SENTRY_DSN === undefined) process.env.SENTRY_DSN = "";

/**
 * ═══ ENVIRONNEMENT ET SUIVI D'ERREURS — AVANT TOUT LE RESTE ═══════════════
 *
 * ⚠️ L'ORDRE DE CE BLOC EST LA MOITIÉ DU CORRECTIF, et il ne se déduit d'aucun
 * nom de fonction.
 *
 * `Sentry.init()` était appelé ~200 lignes plus bas, APRÈS `require("express")`.
 * Depuis la v8 du SDK, l'instrumentation automatique repose sur OpenTelemetry,
 * qui enrobe les modules AU CHARGEMENT : initialiser après le `require` d'Express
 * revient à ne pas l'instrumenter du tout. Déplacer ce bloc plus bas rouvre le
 * défaut sans produire la moindre erreur — c'est précisément ce qui l'avait
 * rendu invisible (défaut D1).
 *
 * `appEnv` n'a aucune dépendance et `errorTracking` n'en a que deux modules
 * purs : les charger ici ne coûte rien et ne peut rien casser.
 */
const { startupReport: envStartupReport, APP_ENV } = require("./services/appEnv");
const {
  initErrorTracking,
  errorTrackingStatus,
  setupExpressErrorHandler: setupSentryExpressErrorHandler,
} = require("./services/errorTracking");
const { shutdownTelemetry, startTelemetry } = require("./services/telemetry");

{
  const rapport = envStartupReport();
  console[rapport.level === "warn" ? "warn" : "log"](rapport.message);
}

/* Journaux regroupés et suivi d'une demande. AVANT Express : les outils se branchent au chargement. */
startTelemetry({ service: "tx-core" });

/**
 * ═══ FRONTIÈRE DES MONDES — AVANT TOUT LE RESTE ═══════════════════════════
 *
 * La production refuse tout ce qui ouvrirait la simulation ; la simulation
 * refuse toute clé d'un service réel. Voir `services/sandboxEnvironment.js`.
 */
try {
  require("./services/sandboxEnvironment").assertEnvironmentBoundary();
} catch (err) {
  console.error(`❌ Démarrage refusé — ${err?.message}`);
  process.exit(1);
}

initErrorTracking();

const path = require("path");
const fs = require("fs");
const { timingSafeEqualStr } = require("./utils/internalTokens");
const express = require("express");
const helmet = require("helmet");
const compression = require("compression");
const cookieParser = require("cookie-parser");
const mongoSanitize = require("express-mongo-sanitize");
// Équivalent exact de xss-clean (abandonné), 2026-11-11 : `middleware/inputHtmlEscape.js`.
const xssClean = require("./middleware/inputHtmlEscape");
const hpp = require("hpp");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const cors = require("cors");
const yaml = require("js-yaml");
const swaggerUi = require("swagger-ui-express");

// `config` est déjà chargé et validé en tête de fichier.
const { connectTransactionsDB } = require("./config/db");
const { auditerIndex } = require("./services/indexAudit");
const {
  resolveRedisConnection,
  diagnoseRedisError,
} = require("./services/redisUrl");

/**
 * ⚠️ AU NIVEAU DU MODULE, PAS DANS LE BLOC `if (redisUrl)`.
 *
 * `closeOfflineQueueWhenReady` sert à DEUX endroits distincts : le client de
 * limitation de débit (dans ce bloc) et le client d'abonnement du moteur de
 * risque (dans `bootstrap()`). Un `const` déclaré dans le premier n'est pas
 * visible depuis le second — l'erreur ne serait apparue qu'à l'exécution, au
 * démarrage, en production.
 */
const {
  COMMAND_TIMEOUT_MS,
  closeOfflineQueueWhenReady,
  neutralizeScriptLoadRejections,
} = require("./services/redisStoreSafety");
const { createMetrics } = require("./services/metrics");
const { registerRedisMetrics } = require("./services/redisMetrics");
const { registerMongoPoolMetrics } = require("./services/mongoPoolMetrics");
const { registerWorkerMetrics, declareWorker, WORKERS } = require("./services/workerMetrics");
const {
  createTxMetrics,
  setTxMetrics,
  getTxMetrics: getTxMetricsInstance,
} = require("./services/txMetrics");
const {
  startReconciliationWorker,
} = require("./services/reconciliation/reconciliationScheduler");
const {
  startSettlementReplayWorker,
} = require("./services/settlement/settlementReplay");
const { startMonerailsSyncWorker } = require("./services/monerails/monerailsSync");
const { startEftrScanWorker } = require("./services/regulatory/eftrScanner");
const {
  checkCriticalIndexes,
  formatCriticalIndexesReport,
} = require("./services/ledger/verifyDedupIndex");
const {
  describeProviderRails,
  formatProviderRailsReport,
  assertProviderRails,
} = require("./providers/providerConfigReport");
const { protect } = require("./middleware/authMiddleware");
const errorHandler = require("./middleware/errorHandler");
const logger = require("./logger");

const { getTxConn, getUsersConn } = require("./config/db");
const { createReadiness } = require("./services/readiness");

/**
 * Sondes de disponibilité — voir `src/services/readiness.js`.
 *
 * Les deux connexions sont critiques : `tx` porte le grand livre, `users` sert
 * à résoudre les comptes. L'une sans l'autre ne permet pas de traiter une
 * transaction.
 */
const readiness = createReadiness({
  readConnections: () => {
    const states = ["disconnected", "connected", "connecting", "disconnecting"];
    const label = (rs) => states[rs] || "unknown";

    const read = (getter) => {
      try {
        const c = getter?.();
        return c ? label(c.readyState) : "not_initialized";
      } catch {
        return "unknown";
      }
    };

    return { tx: read(getTxConn), users: read(getUsersConn) };
  },
  required: ["tx", "users"],
  logger,
});
const { requireRole } = require("./middleware/authz");

const tryRequire = (name) => {
  try {
    return require(name);
  } catch (_) {
    return null;
  }
};

function getInternalTokens() {
  const legacy = String(
    process.env.INTERNAL_TOKEN || config.internalToken || ""
  ).trim();

  const gateway = String(
    process.env.GATEWAY_INTERNAL_TOKEN ||
      config?.internalTokens?.gateway ||
      legacy
  ).trim();

  const principal = String(
    process.env.PRINCIPAL_INTERNAL_TOKEN ||
      process.env.INTERNAL_REFERRAL_TOKEN ||
      config?.internalTokens?.principal ||
      legacy
  ).trim();

  const txCore = String(
    process.env.TX_CORE_INTERNAL_TOKEN ||
      config?.internalTokens?.txCore ||
      legacy
  ).trim();

  return {
    legacy,
    gateway,
    principal,
    txCore,
  };
}

function getHeaderInternalToken(req) {
  const raw =
    req.headers["x-internal-token"] ||
    req.headers["x-paynoval-internal-token"] ||
    "";

  return Array.isArray(raw) ? raw[0] : raw;
}

function isTrustedInternalCall(req) {
  const got = String(getHeaderInternalToken(req) || "").trim();
  if (!got) return false;

  const { gateway, principal, legacy, txCore } = getInternalTokens();

  const expected = [gateway, principal, legacy, txCore]
    .map((x) => String(x || "").trim())
    .filter(Boolean);

  if (!expected.length) return false;

  return expected.some((exp) => timingSafeEqualStr(got, exp));
}

// ─────────────────────────────────────────────────────────────
// Sentry
// ─────────────────────────────────────────────────────────────
/**
 * ⚠️ IL Y AVAIT ICI UN SECOND POINT D'INITIALISATION DE SENTRY — RETIRÉ.
 *
 * Il faisait `Sentry.init()` à cet endroit, c'est-à-dire APRÈS
 * `require("express")` : trop tard pour l'instrumentation automatique du SDK
 * v8+. Et les deux gestionnaires qu'il montait plus bas passaient par
 * `Sentry.Handlers`, retiré en v8 — donc `undefined` sur la 9.47.1 installée,
 * donc sautés en silence par un `?.`.
 *
 * L'initialisation vit désormais en TÊTE DE FICHIER, avant le premier `require`
 * instrumenté, dans `services/errorTracking.js`. Ce module refuse d'initialiser
 * un SDK dont l'API attendue est absente, et le DIT avec sa conséquence, au
 * lieu de se désactiver sans bruit.
 *
 * NE PAS réintroduire d'appel à `Sentry.init` ici : deux initialisations ne
 * produisent aucune erreur, et la seconde écraserait la configuration de
 * masquage (`beforeSend`) de la première. Le seul symptôme serait une donnée
 * sensible expédiée à un tiers — c'est-à-dire aucun symptôme visible.
 */

const app = express();
app.set("trust proxy", 1);

/**
 * ═══ MÉTRIQUES ════════════════════════════════════════════════════════════
 *
 * Ce service n'avait AUCUNE instrumentation : impossible de dire si une
 * confirmation lente vient de Mongo, de la tarification, ou de Wave. Or c'est
 * la seule question dont la réponse change ce qu'on fait pendant un incident.
 *
 * `metrics` mesure les requêtes HTTP par motif de route (cardinalité bornée —
 * voir l'en-tête du module). `txMetrics` ajoute la latence et le taux d'erreur
 * PRESTATAIRE, instrumentés en un point unique (`providers/providerSelector.js`).
 *
 * L'instance est posée dans le registre de processus **avant** tout montage de
 * route : `providerSelector` la lit paresseusement, et tant qu'elle n'est pas
 * posée les appels prestataires fonctionnent sans être mesurés.
 */
const metrics = createMetrics({ client: require("prom-client") });

setTxMetrics(
  createTxMetrics({ client: require("prom-client"), register: metrics.register })
);

/**
 * Monté TÔT, pour englober le temps passé dans les autres intergiciels et pas
 * seulement dans le contrôleur.
 */
/**
 * ⚠️ MONTÉ AVANT LES MÉTRIQUES, ET C'EST L'ORDRE QUI COMPTE.
 *
 * Tout ce qui journalise ensuite — un rejet 429, une erreur de validation, un
 * refus d'idempotence — doit disposer du MÊME identifiant. Monté plus bas, la
 * moitié des lignes qui décrivent un échec n'en auraient pas : exactement
 * celles qu'on cherche quand on remonte un incident.
 *
 * `utils/idempotency.js`, `providerHttpClient.js` et
 * `internalPaymentsController.js` lisaient déjà `req.headers["x-request-id"]`
 * avec un repli sur chaîne vide. Ils reçoivent désormais une valeur toujours
 * présente et toujours inoffensive, sans qu'aucun d'eux ait à changer.
 */
const { requestIdMiddleware } = require("./utils/requestId");
const { releaseId } = require("./utils/releaseId");
const { requestContextMiddleware } = require("./utils/requestContext");

app.use(requestIdMiddleware);
app.use(requestContextMiddleware);

app.use(metrics.httpMiddleware);

// ─────────────────────────────────────────────────────────────
// OpenAPI
// ─────────────────────────────────────────────────────────────
const OPENAPI_PATH =
  process.env.OPENAPI_SPEC_PATH || path.join(__dirname, "../docs/openapi.yaml");

let openapiSpec = {};

try {
  const raw = fs.readFileSync(OPENAPI_PATH, "utf8");
  openapiSpec = yaml.load(raw);
} catch (e) {
  logger.error(`[Swagger] Load error ${OPENAPI_PATH}: ${e.message}`);

  openapiSpec = {
    openapi: "3.0.0",
    info: {
      title: "Docs indisponibles",
      version: "0.0.0",
    },
  };
}

// ─────────────────────────────────────────────────────────────
// Security headers
// ─────────────────────────────────────────────────────────────
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);

app.use(
  helmet.hsts({
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  })
);

if (config.env === "production") {
  const sslify = tryRequire("express-sslify");

  if (sslify?.HTTPS) {
    app.use(sslify.HTTPS({ trustProtoHeader: true }));
  } else {
    logger.warn(
      "[ssl] express-sslify non installé — redirection HTTPS non appliquée"
    );
  }
}

// ─────────────────────────────────────────────────────────────
// CORS
// ─────────────────────────────────────────────────────────────
const mergeToList = (value) => {
  if (!value) return [];

  if (Array.isArray(value)) {
    return value.filter(Boolean);
  }

  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
};

const configCors =
  config?.cors?.origins ||
  config?.cors?.origin ||
  config?.cors?.allowedOrigins ||
  [];

const allowedOrigins = [
  ...mergeToList(process.env.CORS_ORIGINS),
  ...mergeToList(configCors),
].filter(Boolean);

const hasWildcard = allowedOrigins.includes("*");

app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      if (hasWildcard) return cb(null, true);

      return cb(null, allowedOrigins.includes(origin));
    },
    credentials: true,
    allowedHeaders: [
      "Authorization",
      "Content-Type",

      "X-Request-Id",
      "x-request-id",

      "Idempotency-Key",
      "idempotency-key",
      "x-idempotency-key",

      "x-internal-token",
      "x-paynoval-internal-token",
      "x-service-name",
      "x-user-id",
      "x-device-id",
      "x-session-id",

      "x-provider",
      "x-rail",

      "x-signature",
      "x-timestamp",

      "x-wave-signature",
      "x-wave-timestamp",

      "x-orange-signature",
      "x-orange-timestamp",

      "x-mtn-signature",
      "x-mtn-timestamp",

      "x-moov-signature",
      "x-moov-timestamp",

      // `x-bank-*` et `stripe-signature` retirés le 2026-09-08 : ces rails
      // n'existent plus, donc aucun rappel ne peut légitimement les porter.
      // Un en-tête accepté pour un rail mort élargit la surface sans usage.
      "x-visa-signature",
      "x-visa-timestamp",
    ],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  })
);

// ─────────────────────────────────────────────────────────────
// Compression & logs
// ─────────────────────────────────────────────────────────────
app.use(compression());

app.use(
  morgan("combined", {
    stream: {
      write: (msg) => logger.info(msg.trim()),
    },
  })
);

/**
 * ⚠️ IL Y AVAIT ICI `sentry.Handlers.requestHandler()` — RETIRÉ, ET IL NE FAUT
 * PAS LE REMETTRE.
 *
 * Depuis la v8 du SDK, il n'y a plus de `requestHandler` à monter : la requête
 * est instrumentée automatiquement par l'initialisation faite en tête de
 * fichier. Seul le gestionnaire d'ERREURS reste à poser explicitement, et il
 * l'est plus bas, après les routes.
 */

// ─────────────────────────────────────────────────────────────
// Body parsers
// ─────────────────────────────────────────────────────────────
app.use(
  express.json({
    limit: "256kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);

app.use(express.urlencoded({ extended: true, limit: "50kb" }));
app.use(cookieParser());

// ─────────────────────────────────────────────────────────────
// Health / Root
// ─────────────────────────────────────────────────────────────
/**
 * VIVACITÉ. Toujours 200 tant que la boucle d'événements répond — elle ne doit
 * dépendre d'aucune dépendance externe, sinon l'orchestrateur redémarre
 * l'instance en boucle pendant une panne Mongo. Voir `src/services/readiness.js`.
 */
app.get("/health", (_req, res) =>
  res.json({
    status: "UP",
    timestamp: new Date().toISOString(),
  })
);

app.get("/healthz", (_req, res) =>
  res.json({
    status: "UP",
    version: releaseId(),
    timestamp: new Date().toISOString(),
  })
);

/**
 * ⚠️ `/metrics` N'EST PAS PUBLIQUE.
 *
 * Elle divulgue la carte du service : routes internes, volumes, taux d'erreur,
 * noms de prestataires. C'est un plan de reconnaissance offert. Elle est donc
 * derrière le jeton interne, comme `/api/v1/internal` — même posture que le
 * backend principal.
 */
app.get("/metrics", async (req, res) => {
  if (!isTrustedInternalCall(req)) {
    return res.status(404).end();
  }

  try {
    res.set("Content-Type", metrics.contentType);
    res.set("Cache-Control", "no-store");
    return res.send(await metrics.metrics());
  } catch (err) {
    return res.status(500).send(`# collecte impossible: ${err?.message || err}\n`);
  }
});

/**
 * DISPONIBILITÉ. 503 quand une connexion critique manque.
 *
 * ⚠️ C'est CETTE route que le répartiteur doit interroger. Sur ce service en
 * particulier, une instance qui ne peut pas atteindre la base des transactions
 * ne doit recevoir AUCUNE requête : elle échouerait au milieu d'un mouvement
 * d'argent plutôt qu'avant.
 */
app.get("/readyz", (_req, res) => {
  const state = readiness.snapshot();

  res.set("Cache-Control", "no-store");

  return res.status(state.httpStatus).json({
    ready: state.ready,
    status: state.status,
    checks: state.checks,
    timestamp: new Date().toISOString(),
  });
});

app.get("/", (_req, res) =>
  res.send("🚀 API PayNoval Transactions Service is running")
);

// ─────────────────────────────────────────────────────────────
// Swagger UI
// ─────────────────────────────────────────────────────────────
const docsGuards = [];

if (config.env === "production") {
  docsGuards.push(protect, requireRole(["admin", "developer", "superadmin"]));
}

const { contentSecurityPolicy } = require("helmet");

app.use(
  "/docs",
  contentSecurityPolicy({
    useDefaults: true,
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'", "'unsafe-inline'"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:"],
      "object-src": ["'none'"],
      "frame-ancestors": ["'none'"],
    },
  })
);

app.use(
  "/docs",
  docsGuards,
  swaggerUi.serve,
  swaggerUi.setup(openapiSpec, {
    explorer: true,
    customSiteTitle: "PayNoval Interne API",
    swaggerOptions: {
      displayOperationId: true,
      persistAuthorization: true,
    },
  })
);

// Mêmes gardes que `/docs` : la description de l'API interne se lisait sans
// aucune identification en production (2026-12-24).
app.get("/openapi.yaml", docsGuards, (_req, res) => {
  try {
    res.setHeader("Content-Type", "text/yaml; charset=utf-8");
    res.send(fs.readFileSync(OPENAPI_PATH, "utf8"));
  } catch (_e) {
    res.status(500).json({
      success: false,
      error: "Spec YAML introuvable",
    });
  }
});

app.get("/openapi.json", docsGuards, (_req, res) => res.json(openapiSpec));

// ─────────────────────────────────────────────────────────────
// Sanitizers
// IMPORTANT :
// - Les webhooks providers doivent rester AVANT les sanitizers
// ─────────────────────────────────────────────────────────────
function mountSanitizers() {
  app.use(mongoSanitize());
  app.use(xssClean());
  app.use(hpp());
}

// ─────────────────────────────────────────────────────────────
// Rate limit global
// ─────────────────────────────────────────────────────────────
let globalRateLimiter;
let RedisStore;
let Redis;
let redisClient;

try {
  ({ RedisStore } = require("rate-limit-redis"));
  Redis = require("ioredis");
} catch (_) {
  // fallback mémoire
}

/**
 * ═══ LE PLAFOND SE COMPTE PAR COMPTE, PLUS PAR ADRESSE ══════════════════════
 *
 * Tx-Core n'est jamais joint directement : tout son trafic utilisateur arrive
 * par la passerelle, donc d'une poignée d'adresses. Le plafond par IP — la clé
 * par défaut d'`express-rate-limit` — comptait donc les requêtes de TOUS les
 * clients dans un seul seau de 100. Le 2026-08-19, un utilisateur seul l'a
 * épuisé et `GET /api/v1/transactions` a répondu 429 ; la passerelle a traduit
 * l'échec en liste vide, et l'historique a paru disparaître.
 *
 * Stripe, PayPal et Wise comptent par compte, jamais par adresse réseau. La
 * défense contre les inondations appartient à la couche qui voit les vraies
 * adresses — chez nous la passerelle. Chaque étage protège ce qu'il est seul à
 * pouvoir observer.
 *
 * La décision vit dans `src/utils/rateLimitKey.js`, module pur et testé.
 */
const rateLimitKey = require("./utils/rateLimitKey");

const RL_AUTH_MAX = (() => {
  const n = Number(process.env.RATE_LIMIT_AUTH_MAX);
  return Number.isFinite(n) && n > 0 ? n : rateLimitKey.DEFAULT_AUTH_MAX;
})();

const RL_ANON_MAX = (() => {
  const n = Number(process.env.RATE_LIMIT_ANON_MAX);
  return Number.isFinite(n) && n > 0 ? n : rateLimitKey.DEFAULT_ANON_MAX;
})();

/**
 * Vérifie la SIGNATURE, et rien d'autre.
 *
 * On ne contrôle ni l'émetteur ni l'audience ici : ces règles appartiennent à
 * `authMiddleware`, qui s'exécute plus loin et rejette pour de bon. Les
 * dupliquer les ferait diverger — et un jeton refusé ici mais accepté là
 * retomberait dans le seau partagé sans que personne ne comprenne pourquoi.
 * Tout ce qu'on demande à cette étape, c'est de ne pas prendre pour argent
 * comptant un identifiant que l'appelant aurait écrit lui-même.
 */
function verifyForRateLimit(token) {
  const secret = process.env.JWT_SECRET || "";
  if (!secret) return null;

  return jwt.verify(token, secret, { algorithms: ["HS256"] });
}

function identifyCaller(req) {
  return rateLimitKey.identify(req, verifyForRateLimit);
}

const baseRateLimitConfig = {
  windowMs: 15 * 60 * 1000,

  keyGenerator: (req) =>
    rateLimitKey.bucketFor({ ...identifyCaller(req), ip: req.ip }),

  max: (req) =>
    rateLimitKey.limitFor(identifyCaller(req), {
      authMax: RL_AUTH_MAX,
      anonMax: RL_ANON_MAX,
    }),

  standardHeaders: true,
  legacyHeaders: false,

  /**
   * `Retry-After` est ce qui rend le 429 exploitable : sans lui, un client
   * réessaie immédiatement et aggrave la saturation qu'il vient de provoquer.
   */
  handler: (req, res) => {
    const resetTime = req.rateLimit?.resetTime;
    const seconds = resetTime
      ? Math.max(1, Math.ceil((new Date(resetTime).getTime() - Date.now()) / 1000))
      : 60;

    res.set("Retry-After", String(seconds));

    return res.status(429).json({
      success: false,
      code: "rate_limited",
      error: "Trop de requêtes, veuillez réessayer plus tard.",
      retryAfterSec: seconds,
    });
  },

  message: {
    success: false,
    error: "Trop de requêtes, veuillez réessayer plus tard.",
  },
  skip: (req) => {
    if (
      req.path.startsWith("/docs") ||
      req.path.startsWith("/openapi") ||
      req.path === "/health" ||
      req.path === "/api/v1/health" ||
      req.path.startsWith("/webhooks/providers")
    ) {
      return true;
    }

    if (isTrustedInternalCall(req)) {
      return true;
    }

    if (
      req.path === "/api/v1/cagnotte/participation/settle" ||
      /**
       * Devis, remboursement et position de coffre (2026-09-10) : même nature
       * que le règlement — appels service-à-service du backend, authentifiés
       * par jeton interne. Le trafic utilisateur est limité en amont, au bord
       * et dans le backend, là où l'utilisateur est connu.
       */
      req.path === "/api/v1/cagnotte/participation/quote" ||
      req.path === "/api/v1/cagnotte/participation/refund" ||
      req.path === "/api/v1/cagnotte/vaults/open" ||
      req.path === "/api/v1/cagnotte/external-participation/quote" ||
      // Remboursement invité et son état : appels du backend (jeton interne).
      req.path === "/api/v1/cagnotte/external-participation/refund" ||
      /^\/api\/v1\/cagnotte\/refunds\/[^/]+$/.test(req.path) ||
      /^\/api\/v1\/cagnotte\/vaults\/[^/]+\/position$/.test(req.path) ||
      req.path === "/api/v1/cagnotte/vault-withdrawals/settle" ||
      req.path === "/api/v1/cagnotte/closure-fees/settle" ||
      /**
       * Participation par LIEN PUBLIC. Exemptée pour la même raison que ses
       * trois voisines : c'est un appel service-à-service du backend principal,
       * pas du trafic utilisateur. La limiter reviendrait à perdre des rappels
       * prestataires déjà authentifiés — donc de l'argent encaissé et non
       * crédité — précisément aux heures de forte affluence.
       */
      req.path === "/api/v1/cagnotte/external-participation/settle" ||
      /**
       * ⚠️ EXEMPTÉE POUR UNE RAISON DIFFÉRENTE DES QUATRE PRÉCÉDENTES, et il
       * faut la dire : celles-là sont du trafic service-à-service pur, celle-ci
       * a une ORIGINE PUBLIQUE — un payeur anonyme sur la page de contribution.
       *
       * Elle est exemptée ICI parce que Tx-Core ne voit que l'adresse de la
       * passerelle : un compteur par IP les fondrait tous en un seul, et le
       * premier afflux de contributions bloquerait tous les payeurs à la fois.
       *
       * La limite qui compte est donc portée par la PASSERELLE, qui voit la
       * vraie adresse du payeur. Si elle disparaissait là-bas, ce chemin
       * n'aurait plus de limite du tout — c'est la contrepartie de cette ligne,
       * et `test/collectionIntent.test.js` la verrouille.
       */
      req.path === "/api/v1/collections/initiate" ||
      /**
       * Code du payeur invité (2026-12-14) : même raison, et un plafond PROPRE
       * par encaissement (`middleware/payerCodeLimiter.js`) le borne ici même.
       */
      /^\/api\/v1\/collections\/[^/]+\/payer-code(?:-resend)?$/.test(req.path)
    ) {
      return true;
    }

    return false;
  },
};

/**
 * Résolution de la connexion Redis — voir `src/services/redisUrl.js`.
 *
 * Auparavant : `if (process.env.REDIS_URL && …)`. Tester la PRÉSENCE d'une
 * variable n'est pas tester sa VALIDITÉ : une valeur non vide mais fautive
 * construisait un client qui ne se connectait jamais, et le repli s'activait
 * en silence. Le résolveur accepte en outre la forme discrète
 * (REDIS_HOST/PORT/USERNAME/PASSWORD/TLS), qui était déclarée dans le `.env`
 * de ce service sans qu'aucune ligne de code ne la lise.
 */
const redisConn = resolveRedisConnection({
  logger,
  scope: "rate-limit",
  consequence:
    "Comptage EN MÉMOIRE : correct sur une seule instance ; à plusieurs, " +
    "chaque limite est multipliée par le nombre d'instances.",
});

if (redisConn.url && RedisStore && Redis) {
  const redisUrl = redisConn.url;

  /**
   * ═══ TROIS RÉGLAGES, TROIS RAISONS ══════════════════════════════════════
   *
   * • TLS UNIQUEMENT SUR `rediss://`. Le `{ tls: {} }` inconditionnel d'avant
   *   forçait une poignée de main TLS même sur une URL `redis://` : elle
   *   échouait, le client ne se connectait jamais, et le service tournait avec
   *   un magasin inutilisable — sans repli, puisque `RedisStore` était bel et
   *   bien construit. La limitation de débit ne comptait donc plus rien.
   *
   * • `enableOfflineQueue: false` **une fois connecté**. Sans cela, une coupure
   *   Redis met les commandes EN ATTENTE : chaque requête HTTP se bloquerait
   *   jusqu'au délai de connexion au lieu d'échouer vite.
   *
   *   ⚠️ Le poser dès la construction faisait rejeter les `SCRIPT LOAD` du
   *   constructeur de `RedisStore`, avant l'ouverture de la socket — d'où les
   *   `unhandledRejection` observés au déploiement du 2026-08-26. La file est
   *   ouverte le temps de la connexion, puis fermée. Voir
   *   `services/redisStoreSafety.js`.
   *
   * • `passOnStoreError: true`. Une panne du compteur ne doit pas arrêter les
   *   transactions : on laisse passer et on journalise. C'est le choix de
   *   Stripe — la limitation protège d'un abus, ce n'est pas une règle métier.
   *
   * Le préfixe est explicite : ce service n'a qu'un limiteur global
   * aujourd'hui, mais il partagera le même Redis que la passerelle et le
   * backend. Sans préfixe, leurs compteurs fusionneraient.
   */
  redisClient = new Redis(redisUrl, {
    /**
     * ⚠️ `true` AU DÉMARRAGE, `false` DÈS LA CONNEXION ÉTABLIE.
     *
     * `false` d'emblée faisait REJETER les deux `SCRIPT LOAD` que le
     * constructeur de `RedisStore` envoie immédiatement — la socket n'étant
     * pas encore ouverte. Ces rejets sont remontés en `unhandledRejection` au
     * déploiement du 2026-08-26. Raisonnement complet dans
     * `services/redisStoreSafety.js`.
     */
    enableOfflineQueue: true,
    maxRetriesPerRequest: 2,
    commandTimeout: COMMAND_TIMEOUT_MS,
    connectTimeout: 5000,
    keepAlive: 30000,
    ...(redisUrl.startsWith("rediss://") ? { tls: {} } : {}),
  });

  closeOfflineQueueWhenReady(redisClient, { logger, label: "rate-limit", failFast: true });

  /**
   * ⚠️ UN SEUL CLIENT REDIS PAR PROCESSUS (invariant A8).
   *
   * Le domaine de la tarification, accueilli le 2026-09-10, cache le
   * référentiel des règles de change. Sans ce registre, il aurait dû ouvrir un
   * SECOND client — doublant sockets, reconnexions et métriques pour la même
   * base. On enregistre donc celui-ci, déjà ouvert.
   */
  require("./services/redisClientAccessor").setClient(redisClient);

  /**
   * ⚠️ LE DIAGNOSTIC EST ÉTRANGLÉ ET EXPLICITE.
   *
   * Cet avertissement se contentait du message brut d'ioredis — « wrong version
   * number », par exemple — qui ne désigne pas le coupable. Et il se répétait à
   * chaque tentative de reconnexion, donc plusieurs fois par seconde : le
   * journal se remplissait d'un message que personne ne lisait plus.
   *
   * Désormais : une explication actionnable (voir `diagnoseRedisError`) et une
   * ligne par minute au maximum.
   */
  let lastRedisLogAt = 0;

  redisClient.on("error", (err) => {
    const now = Date.now();
    if (now - lastRedisLogAt < 60000) return;
    lastRedisLogAt = now;

    logger.warn(
      `[rate-limit] Redis indisponible — comptage EN MÉMOIRE, donc par instance. ` +
        `${diagnoseRedisError(err, redisUrl)} (message d'origine : ${err?.message || err})`
    );
  });

  /**
   * ⚠️ `passOnStoreError` N'EXISTE PAS EN express-rate-limit v6 (version de ce
   * service). Une erreur du magasin y remonte en 500 : brancher Redis tel quel
   * ferait échouer TOUTES les requêtes de transaction pendant une coupure du
   * cache. Le repli est donc fourni explicitement — voir
   * `src/services/resilientStore.js`.
   */
  const { createResilientStore } = require("./services/resilientStore");
  const { MemoryStore } = require("express-rate-limit");

  globalRateLimiter = rateLimit({
    ...baseRateLimitConfig,
    store: createResilientStore({
      primary: neutralizeScriptLoadRejections(
        new RedisStore({
          prefix: "rl:tx-core-global:",
          sendCommand: (...args) => redisClient.call(...args),
        }),
        { logger }
      ),
      fallback: new MemoryStore(),
      logger,
    }),
  });

  logger.info("[rate-limit] magasin Redis partagé actif (rl:tx-core-global:)");
} else {
  globalRateLimiter = rateLimit(baseRateLimitConfig);

  if (process.env.REDIS_URL) {
    logger.warn(
      "[rate-limit] REDIS_URL défini mais modules absents — fallback mémoire activé"
    );
  }
}

/**
 * ─────────────────────────────────────────────────────────────
 * MÉTRIQUES DES DÉPENDANCES : REDIS (§37) ET POOL MONGO (§41)
 * ─────────────────────────────────────────────────────────────
 *
 * ⚠️ ICI, ET PAS PLUS HAUT : `redisClient` n'existe qu'après le bloc
 * ci-dessus. Le brancher avant enregistrerait les jauges avec un client
 * `undefined`, donc rien du tout — et le journal de démarrage annoncerait
 * une absence de Redis qui n'en est pas une.
 *
 * On PASSE le client déjà ouvert (`getClient`), on n'en construit aucun :
 * invariant 8 — aucune requête HTTP ne crée de connexion Redis. La scrutation
 * `/metrics` réutilise la connexion de la limitation de débit.
 *
 * Les jauges de pool Mongo s'enregistrent maintenant, alors qu'aucune connexion
 * n'est encore ouverte (`bootstrap()` s'en charge plus tard) : elles parcourent
 * le registre de pools AU MOMENT de la scrutation, donc un pool connecté ensuite
 * apparaît de lui-même. Voir `services/mongoPoolMetrics.js`.
 */
registerRedisMetrics(metrics, {
  getClient: () => redisClient || null,
  logger,
});

registerMongoPoolMetrics(metrics, { logger });

/**
 * MÉTRIQUES DES TRAVAILLEURS DE FOND.
 *
 * Même raison d'être ici que pour les pools Mongo : les jauges s'enregistrent
 * MAINTENANT, alors qu'aucun worker n'a démarré (`bootstrap()` s'en charge plus
 * loin). Elles parcourent le registre de workers AU MOMENT de la scrutation,
 * donc un worker déclaré ensuite apparaît de lui-même — et un worker qui ne se
 * déclare JAMAIS sort en `worker_enabled=-1`, ce qui est précisément le signal
 * qu'on n'avait pas : jusqu'ici, un worker mort laissait `/metrics` muet et
 * `/readyz` vert. Voir `services/workerMetrics.js`.
 */
registerWorkerMetrics(metrics, { logger });

/**
 * RETARD DES CONSOMMATEURS DU BUS — ajouté le 2026-09-23.
 *
 * `registerWorkerMetrics` ne voit que les boucles de CE processus. Les
 * consommateurs du bus tournent ailleurs, par conception, et n'étaient mesurés
 * nulle part : un utilisateur a fait une transaction avec les trois canaux
 * activés et n'a rien reçu, parce que `worker:notifications` n'était pas
 * déployé — sans qu'aucune série, aucune sonde ni aucun journal ne le dise.
 * Voir l'en-tête de `services/events/busHealth.js`.
 */
const busHealth = require("./services/events/busHealth");
busHealth.registerMetrics(metrics);

// Debug interne temporaire.
app.use((req, _res, next) => {
  if (
    req.path.startsWith("/api/v1/cagnotte") ||
    req.path.startsWith("/api/v1/internal")
  ) {
    logger.info("[TX CORE][internal-check]", {
      path: req.path,
      internalTokenPresent:
        !!req.headers["x-internal-token"] ||
        !!req.headers["x-paynoval-internal-token"],
      trusted: isTrustedInternalCall(req),
    });
  }

  next();
});

app.use(globalRateLimiter);

// ─────────────────────────────────────────────────────────────
// Slow-down / protection routes sensibles
// ─────────────────────────────────────────────────────────────
const slowDown = tryRequire("express-slow-down");

const authLimiter = require("./middleware/sharedRateLimit").sharedRateLimit({
  prefix: "rl:tx-core-auth:",
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: "Trop de tentatives. Réessayez plus tard.",
  },
  skip: (req) => isTrustedInternalCall(req),
});

const authSlow = slowDown
  ? slowDown({
      windowMs: 10 * 60 * 1000,
      delayAfter: 10,
      delayMs: () => 250,
    })
  : (_req, _res, next) => next();

app.use(
  [
    "/api/v1/auth/login",
    "/api/v1/payments/confirm",
    "/api/v1/transactions/confirm",
  ],
  authSlow,
  authLimiter
);

// ─────────────────────────────────────────────────────────────
// Worker auto-cancel transactions
// ─────────────────────────────────────────────────────────────
let server = null;
let autoCancelWorker = null;
let sandboxSettlementWorker = null;
let reconciliationWorker = null;
let settlementReplayWorker = null;
let monerailsSyncWorker = null;
let eftrScanWorker = null;
let referralOutboxWorker = null;
let eventRelay = null;
let busHealthMonitor = null;
let inlineConsumers = null;

/**
 * Worker de livraison des evenements de parrainage.
 *
 * Il consomme la file ecrite par `referralEventOutbox` lors de la confirmation
 * des transactions et notifie le backend principal. Son absence ne bloque aucun
 * mouvement financier : les evenements s'accumulent en file et repartiront des
 * son demarrage — c'est precisement la propriete recherchee.
 */
function startReferralWorker() {
  try {
    const {
      startReferralOutboxWorker,
    } = require("./services/referral/referralOutboxWorker");

    const worker = startReferralOutboxWorker();

    logger.info("🎁 Worker parrainage active", {
      intervalMs: Number(process.env.REFERRAL_OUTBOX_INTERVAL_MS || 5000),
      batchSize: Number(process.env.REFERRAL_OUTBOX_BATCH_SIZE || 50),
    });

    return worker;
  } catch (err) {
    logger.error("❌ Worker parrainage non demarre", {
      err: err?.message || err,
    });
    return null;
  }
}

function startAutoCancelWorker() {
  if (process.env.TX_AUTO_CANCEL_WORKER === "false") {
    logger.warn("⏱️ Auto-cancel TX worker désactivé par TX_AUTO_CANCEL_WORKER=false");
    // Déclaré éteint : sans cela il se lirait « jamais démarré », qui alerte.
    declareWorker(WORKERS.TX_AUTO_CANCEL, { enabled: false, logger });
    return null;
  }

  try {
    const {
      startTransactionAutoCancelWorker,
    } = require("./services/transactionAutoCancelService");

    if (typeof startTransactionAutoCancelWorker !== "function") {
      throw new Error(
        "startTransactionAutoCancelWorker introuvable dans services/transactionAutoCancelService"
      );
    }

    const worker = startTransactionAutoCancelWorker({
      intervalMs: Number(process.env.TX_AUTO_CANCEL_INTERVAL_MS || 300000),
      batchSize: Number(process.env.TX_AUTO_CANCEL_BATCH_SIZE || 50),
    });

    logger.info("⏱️ Auto-cancel TX worker activé", {
      intervalMs: Number(process.env.TX_AUTO_CANCEL_INTERVAL_MS || 300000),
      batchSize: Number(process.env.TX_AUTO_CANCEL_BATCH_SIZE || 50),
      afterDays: Number(process.env.TX_AUTO_CANCEL_AFTER_DAYS || 7),
    });

    return worker;
  } catch (err) {
    logger.error("❌ Impossible de démarrer le worker auto-cancel TX", {
      message: err?.message || err,
      stack: err?.stack || "",
    });

    const required =
      String(process.env.TX_AUTO_CANCEL_REQUIRED || "true").toLowerCase() !==
      "false";

    if (required) {
      throw err;
    }

    return null;
  }
}

async function bootstrap() {
  try {
    /**
     * Sur quelles données travaille-t-on ? (règle B.6, défaut A1)
     *
     * Tx Core est le moteur qui déplace l'argent : une erreur de base y est la
     * plus coûteuse des trois services. La garde annonce cluster et base, et
     * refuse un démarrage dont NODE_ENV contredit ce qu'elle voit.
     */
    try {
      const { assertDatabaseEnvironment } = require("./utils/dbEnvironmentGuard");

      for (const [label, uri] of [
        ["base Users", process.env.MONGO_URI_USERS],
        ["base Transactions", process.env.MONGO_URI_TRANSACTIONS],
      ]) {
        if (uri) assertDatabaseEnvironment(uri, { label, logger });
      }
    } catch (err) {
      logger.error(
        `❌ Démarrage refusé — garde d'environnement de base : ${err?.message}`
      );
      process.exit(1);
    }

    await connectTransactionsDB();
    readiness.markStarted();

    /**
     * AUDIT DES INDEX — contrepartie observable de `autoIndex: false`.
     *
     * Les index ne se créent plus au démarrage (voir `config/db.js`). Le prix
     * de cette sécurité, c'est qu'un index déclaré et jamais posé n'existe
     * pas et ne dit rien : la requête rend le bon résultat, en balayant la
     * collection. Cet audit rend l'écart visible, nommément, au démarrage.
     *
     * Volontairement NON bloquant et sans `await` fautif : un audit
     * indisponible ne doit pas empêcher un service sain de servir. Il ne crée
     * ni ne supprime jamais d'index.
     */
    auditerIndex(getTxConn(), { logger }).catch(() => {});

    /**
     * REGISTRE DES COMPTES INTERNES — chargé AVANT de servir, et annoncé.
     *
     * Le rôle (`FEES_TREASURY`) se résout désormais par la base, plus par une
     * variable d'environnement qui pouvait pointer vers un compte périmé : le
     * 2026-09-22, frais et marge de change étaient crédités sur des comptes
     * sans propriétaire, et deux `OPERATIONS_TREASURY` coexistaient. Un écart
     * est journalisé AVEC SA CONSÉQUENCE (règle B.6) ; le chemin de l'argent,
     * lui, refuse déjà toute trésorerie non enregistrée (règle B.2).
     */
    try {
      const {
        loadTreasuryRegistry,
        auditTreasuryRegistry,
        TREASURY_SYSTEM_TYPES,
        STATUS,
      } = require("./services/treasuryRegistry");

      const txDb = getTxConn().db;
      await loadTreasuryRegistry(txDb);

      const wallets = await txDb
        .collection("txsystembalances")
        .find({ isActive: { $ne: false } }, { projection: { userId: 1, systemType: 1, isActive: 1 } })
        .toArray();

      const systemUsers = await getUsersConn()
        .db.collection("users")
        .find({ isSystem: true }, { projection: { systemType: 1 } })
        .toArray();

      const envIds = Object.fromEntries(
        TREASURY_SYSTEM_TYPES.map((t) => [t, String(process.env[`${t}_USER_ID`] || "").trim()])
      );

      const rows = auditTreasuryRegistry({ wallets, envIds, systemUsers });
      const ecarts = rows.filter((r) => r.status !== STATUS.OK);

      /**
       * Trésoreries de SIMULATION — contrôlées seulement si la simulation est
       * ouverte : fermée, leur absence ne gêne personne et l'annoncer serait
       * du bruit. Ouverte, une trésorerie manquante fait échouer en fermeture
       * toute transaction sandbox portant des frais : on le dit maintenant.
       */
      const { isSandboxEnabled } = require("./utils/accountMode");
      if (isSandboxEnabled()) {
        const { SANDBOX_TREASURY_SYSTEM_TYPES } = require("./services/treasuryRegistry");
        const sandboxRows = auditTreasuryRegistry({
          wallets,
          envIds: {},
          systemUsers,
          types: SANDBOX_TREASURY_SYSTEM_TYPES,
        });

        for (const row of sandboxRows) {
          if (row.status === STATUS.OK) continue;
          logger.warn(
            `⚠️ Trésorerie de simulation ${row.systemType} : ${row.status}. Conséquence : ` +
              "les transactions sandbox avec frais ou change seront REFUSÉES. " +
              "Provisionner en créant un compte de simulation depuis le back-office."
          );
        }
      }

      if (!ecarts.length) {
        logger.info(
          `✅ Comptes internes : ${rows.length} trésoreries enregistrées, propriétaires vérifiés.`
        );
      } else {
        for (const row of ecarts) {
          logger.error(
            `❌ Compte interne ${row.systemType} : ${row.status}. Conséquence : ` +
              "toute opération sur cette trésorerie sera REFUSÉE (aucun compte n'est choisi par défaut). " +
              "Réparer avec `npm run treasuries:repair`."
          );
        }
      }
    } catch (err) {
      logger.error(
        "❌ Registre des comptes internes ILLISIBLE — les opérations de trésorerie seront refusées : " +
          (err?.message || err)
      );
    }

    /**
     * ÉTAT DES RAILS DE PAIEMENT — AVANT D'ACCEPTER LA MOINDRE REQUÊTE
     * -------------------------------------------------------------------
     * Les sept adapters démarraient en mode simulé par défaut : un rail non
     * configuré ACCEPTAIT l'ordre de virement, réservait les fonds, et ne
     * payait jamais. Rien ne le signalait.
     *
     * `resolveProviderMode()` a fermé cette porte côté paiement. Ce bloc-ci
     * déplace la découverte au démarrage : le journal dit désormais lesquels
     * des sept rails sont réels, lesquels sont simulés, et pourquoi.
     *
     * En production, un rail mal configuré ARRÊTE le démarrage — c'est le
     * `catch` ci-dessous qui fait `process.exit(1)`. Ailleurs, on journalise
     * et on continue : le développement doit tourner sans les identifiants.
     */
    /**
     * ========================================================================
     * MOTEUR DE RISQUE — LISTE NOIRE DYNAMIQUE ET VÉLOCITÉ
     * ========================================================================
     *
     * Amorcé APRÈS la connexion : le magasin de liste noire lit MongoDB, et
     * `getTxConn()` lève tant que `connectTransactionsDB()` n'a pas tourné.
     *
     * ⚠️ LE CLIENT D'ABONNEMENT EST DÉDIÉ, ET C'EST OBLIGATOIRE. Un client
     * Redis passé en mode abonné ne peut plus exécuter de commandes
     * ordinaires : réutiliser `redisClient` casserait la limitation de débit —
     * silencieusement, puisque `resilientStore` bascule en mémoire sans se
     * plaindre.
     *
     * Sans Redis, tout continue de fonctionner : la vélocité rend `null` (que
     * le score traduit en `SIGNAL_UNAVAILABLE`, jamais en zéro) et la liste
     * noire se rafraîchit par TTL au lieu du pub/sub.
     */
    try {
      let riskSubscriber = null;

      if (redisClient && Redis) {
        try {
          /**
           * ⚠️ `enableOfflineQueue: true` EST INDISPENSABLE ICI, ET LE DÉFAUT
           * NE L'AURAIT PAS DONNÉ.
           *
           * `duplicate()` recopie `this.options` — y compris la valeur COURANTE
           * de `enableOfflineQueue`, que `closeOfflineQueueWhenReady` a déjà
           * remise à `false` sur le client principal une fois connecté. Le
           * client dupliqué héritait donc d'une file FERMÉE alors que sa propre
           * poignée de main TLS n'avait pas encore eu lieu — un client dupliqué
           * ouvre sa PROPRE connexion, mesurée à ~1,2 s sur cette
           * infrastructure.
           *
           * Résultat observé en production le 2026-08-26 :
           *
           *     [AML] abonnement à l'invalidation impossible
           *     (Stream isn't writeable and enableOfflineQueue options is false)
           *     — la liste noire se rafraîchira par TTL seul.
           *
           * La conséquence n'est pas cosmétique : ajouter quelqu'un à la liste
           * noire ne se propageait plus aux autres instances qu'à l'expiration
           * du TTL. Une décision de conformité prise à l'instant T ne prenait
           * effet qu'à T + TTL, sur des instances qui continuaient d'accepter
           * ses virements.
           *
           * On rouvre donc la file pour la durée de la connexion, puis on la
           * referme — exactement le traitement du client principal.
           */
          // Sans délai par commande : un abonnement peut attendre la connexion.
          riskSubscriber = redisClient.duplicate({ enableOfflineQueue: true, commandTimeout: undefined });

          closeOfflineQueueWhenReady(riskSubscriber, {
            logger,
            label: "risk",
          });

          riskSubscriber.on("error", (err) => {
            logger.warn(
              `[risk] abonnement liste noire indisponible : ${err?.message || err}`
            );
          });
        } catch (err) {
          logger.warn(`[risk] duplication du client Redis impossible : ${err?.message || err}`);
          riskSubscriber = null;
        }
      }

      const riskEngine = require("./services/risk");
      const etat = await riskEngine.initRiskEngine({
        redisClient,
        redisSubscriber: riskSubscriber,
        logger,
      });

      logger.info(
        `[risk] moteur amorcé — vélocité ${etat.velocityEnabled ? "ACTIVE" : "INACTIVE (pas de Redis)"}, ` +
          `invalidation liste noire ${etat.blacklistSubscribed ? "par pub/sub" : "par TTL seul"}`
      );
    } catch (err) {
      // Fail-open DÉLIBÉRÉ : sans moteur, la liste statique et les limites de
      // base continuent de s'appliquer. Refuser de démarrer priverait les
      // utilisateurs du service entier pour une couche de signalement.
      logger.error(`[risk] amorçage impossible : ${err?.message || err}`);
    }

    /**
     * ══════════════════════════════════════════════════════════════════════
     * INVALIDATION DES BARÈMES ENTRE INSTANCES (2026-09-16)
     * ══════════════════════════════════════════════════════════════════════
     *
     * Publier un barème vidait le cache du SEUL processus qui publiait. Les
     * autres instances servaient l'ancien prix jusqu'à l'expiration de leur TTL
     * — jusqu'à deux minutes pendant lesquelles deux clients identiques
     * recevaient deux prix différents selon l'instance qui répondait.
     *
     * ⚠️ CLIENT D'ABONNEMENT DÉDIÉ, pour la même raison que la liste noire : un
     * client Redis passé en mode abonné ne peut plus exécuter de commandes
     * ordinaires. Et `enableOfflineQueue: true` à la duplication, sans quoi le
     * client hérite d'une file déjà fermée alors que sa propre poignée de main
     * n'a pas eu lieu (défaut mesuré le 2026-08-26 sur l'abonnement AML).
     *
     * Sans Redis, tout continue : l'invalidation retombe sur le TTL. Le
     * démarrage le DIT (règle B.6), il ne le laisse pas deviner.
     */
    try {
      const { initRuleCacheInvalidation } = require("./services/pricing/ruleCache");

      let pricingSubscriber = null;

      if (redisClient && Redis) {
        try {
          pricingSubscriber = redisClient.duplicate({ enableOfflineQueue: true, commandTimeout: undefined });

          closeOfflineQueueWhenReady(pricingSubscriber, {
            logger,
            label: "pricing",
          });

          pricingSubscriber.on("error", (err) => {
            logger.warn(
              `[pricing] abonnement à l'invalidation indisponible : ${err?.message || err}`
            );
          });
        } catch (err) {
          logger.warn(
            `[pricing] duplication du client Redis impossible : ${err?.message || err}`
          );
          pricingSubscriber = null;
        }
      }

      const regime = initRuleCacheInvalidation({
        publisher: redisClient || null,
        subscriber: pricingSubscriber,
        logger,
      });
      // Confirmé par Redis avant d'être annoncé (règle B.6), comme la liste noire.
      const abonne = await regime.pret;

      logger.info(
        `[pricing] invalidation des barèmes ${
          abonne && regime.diffusion
            ? `par pub/sub (${regime.canal})`
            : "par TTL SEUL — une publication tarifaire mettra jusqu'à " +
              `${Math.round(
                Number(process.env.PRICING_RULES_CACHE_TTL_MS || 120000) / 1000
              )} s à se propager aux autres instances`
        }`
      );
    } catch (err) {
      logger.warn(
        `[pricing] invalidation inter-instances non branchée : ${err?.message || err} ` +
          "— CONSÉQUENCE : propagation par TTL seul."
      );
    }

    /**
     * Règle B.6 — le régime des prix s'annonce AVEC sa conséquence.
     *
     * `fournisseurConfigure()` existait depuis le 2026-09-16 pour dire sur quelle
     * source de change PayNoval tarife, mais personne ne l'appelait : le
     * démarrage restait muet sur le point qui décide de la justesse d'un taux.
     */
    try {
      const { regimeDevis } = require("./services/pricing/quoteConsumption");
      const { fournisseurConfigure } = require("./services/pricing/exchangeRateService");

      const devis = regimeDevis();
      if (devis.avertissement) logger.warn(`[pricing] ${devis.avertissement}`);
      logger.info(
        `[pricing] devis ${devis.exige ? "EXIGÉ" : "NON exigé"} à l'initiation (${devis.source})`
      );

      const fx = fournisseurConfigure();
      if (fx.consequence) {
        logger.warn(
          `[pricing] taux de change : ${fx.nom} (cadence ${fx.cadence}) — CONSÉQUENCE : ${fx.consequence}`
        );
      } else {
        logger.info(`[pricing] taux de change : ${fx.nom} (cadence ${fx.cadence})`);
      }
    } catch (err) {
      logger.warn(`[pricing] régime tarifaire non annoncé : ${err?.message || err}`);
    }

    /**
     * L'index de déduplication du grand livre est-il bien en place ?
     *
     * Il se crée à la main (`scripts/ensure-ledger-indexes.js`). S'il manque,
     * le code écrit des clés qu'aucune contrainte n'observe : la protection est
     * affichée mais absente. On le dit bruyamment, sans arrêter le démarrage —
     * priver les utilisateurs du service entier pour une protection qui ne
     * concerne qu'un régime dégradé serait un mauvais arbitrage.
     */
    try {
      const criticalIndexes = await checkCriticalIndexes(getTxConn());
      for (const line of formatCriticalIndexesReport(criticalIndexes)) {
        if (line.includes("❌")) logger.error(line);
        else if (line.includes("⚠️")) logger.warn(line);
        else logger.info(line);
      }
    } catch (err) {
      logger.warn(`[ledger] contrôle de l'index de déduplication ignoré : ${err?.message || err}`);
    }

    /**
     * ══════════════════════════════════════════════════════════════════════
     * ÉTAT DE LA CONFORMITÉ — règle B.6 : le démarrage dit la vérité
     * ══════════════════════════════════════════════════════════════════════
     *
     * Ces deux annonces existent parce que les deux défauts qu'elles couvrent
     * ont été MESURÉS le 2026-09-10, et qu'aucun des deux ne se voyait :
     *
     *   1. le criblage sanctions — 1 359 lignes de service, branché sur l'AML,
     *      et ÉTEINT : `SANCTIONS_SCREENING_ENABLED` n'est renseignée nulle
     *      part et vaut `false` par défaut. Rien ne le disait ;
     *
     *   2. le jeton interne — les routes admin lisaient trois noms de variable
     *      dont AUCUN n'était posé, pendant que la passerelle en envoyait un
     *      quatrième. Tout le back-office rendait 500, et le message accusait
     *      une variable plutôt que la divergence qui l'avait produite.
     *
     * Un service qui démarre en annonçant « j'écoute » sans dire ce qu'il ne
     * fait pas est la panne la plus chère à diagnostiquer.
     */
    try {
      const {
        annoncerPrincipal,
      } = require("./utils/principalEndpoint");

      annoncerPrincipal(process.env, logger);
    } catch (err) {
      logger.error(
        `❌ Annonce du backend principal impossible : ${err?.message || err}`
      );
    }

    try {
      const {
        annoncerJetonsInternes,
      } = require("./utils/internalTokens");

      annoncerJetonsInternes(process.env, logger);
    } catch (err) {
      logger.error(
        `❌ Annonce des jetons internes impossible : ${err?.message || err}`
      );
    }

    /**
     * Module Cagnotte (2026-09-10) : sans les deux trésoreries, tout
     * règlement avec frais ou marge de change est REFUSÉ en fermeture. Le dire
     * ici, avec sa conséquence, plutôt qu'à la première participation.
     */
    try {
      const { announceCagnotteReadiness } = require("./utils/cagnotteReadiness");

      announceCagnotteReadiness(process.env, logger);

    } catch (err) {
      logger.error(
        `❌ Annonce du module Cagnotte impossible : ${err?.message || err}`
      );
    }

    try {
      /**
       * Règle B.6 : un démarrage qui ment est la panne la plus chère. Sans base
       * de lien, aucun transfert vers un portefeuille ou une carte ne peut
       * être envoyé (le destinataire ne recevrait rien) : on le dit.
       */
      if (!require("./services/transferClaims/claimSms").claimLinkBase()) {
        logger.warn(
          "[CLAIM] CLAIM_LINK_BASE_URL absente — CONSÉQUENCE : les transferts vers un " +
            "portefeuille mobile money ou une carte sont REFUSÉS (aucun lien de réception " +
            "ne peut être envoyé au destinataire)."
        );
      } else {
        logger.info("[CLAIM] réclamation par lien active : " + require("./services/transferClaims/claimSms").claimLinkBase());
      }
    } catch (err) {
      logger.error(`❌ Annonce de la réclamation par lien impossible : ${err?.message || err}`);
    }

    try {
      // Identité du destinataire à la réclamation (2026-12-15) : prête, ou la conséquence.
      if (require("./services/transferClaims/claimService").identityConfigured()) {
        logger.info("[claim-identity] vérification du destinataire ACTIVE (Sumsub, pièce + selfie).");
      } else {
        logger.warn(
          "[claim-identity] vérification du destinataire INACTIVE (SUMSUB_APP_TOKEN / SUMSUB_SECRET_KEY / " +
            "SUMSUB_RECIPIENT_LEVEL_NAME) — CONSÉQUENCE : un transfert réel qui l'exige (premier envoi vers un " +
            "numéro, ou dès 200 000 F CFA / 400 $ CA) est REFUSÉ avant toute réservation."
        );
      }
    } catch (err) {
      logger.error(`❌ Annonce de la vérification du destinataire impossible : ${err?.message || err}`);
    }

    try {
      /**
       * Règle B.6 : la vérification du nom du titulaire (2026-12-12). Le mobile
       * money réel passe par Monerails (2026-12-14), qui ne l'offre pas : on le
       * dit, avec sa conséquence pour l'expéditeur.
       */
      logger.info(
        "[name-lookup] nom du titulaire NON vérifiable en réel (Monerails ne l'offre pas) — " +
          "CONSÉQUENCE : l'envoi vers un tiers continue par le lien de réclamation (code SMS + " +
          "question de sécurité) ; la simulation rend un nom fictif selon son scénario."
      );
      // Tickets de vérification (2026-12-13) : actifs, ou leur absence et sa conséquence.
      const ticketLine = require("./services/payoutRecipients/verificationTicket").describeTicketReadiness();
      if (ticketLine.includes("⚠️")) logger.warn(ticketLine);
      else logger.info(ticketLine);
      const codeLine = require("./services/security/paymentCode").paymentCodeStartupLine();
      if (codeLine.includes("⚠️")) logger.warn(codeLine);
      else logger.info(codeLine);
    } catch (err) {
      logger.error(`❌ Annonce de la vérification du nom du titulaire impossible : ${err?.message || err}`);
    }

    /**
     * ⚠️ CE BLOC PEUT REFUSER LE DÉMARRAGE, ET C'EST SA RAISON D'ÊTRE.
     *
     * Le criblage sanctions a été trouvé ÉTEINT le 2026-09-10 : 1 359 lignes de
     * service, branchées sur les deux chemins de l'argent, et
     * `SANCTIONS_SCREENING_ENABLED` renseignée nulle part. Aucun bénéficiaire
     * n'était confronté à une liste, et rien ne le disait.
     *
     * En développement, l'état est toléré et ANNONCÉ avec sa conséquence. En
     * production, il refuse le démarrage : activer par défaut ne réglerait rien
     * — sans fournisseur, le service retombe sur `mock`, qui répond « aucune
     * correspondance » à tout. On remplacerait un contrôle éteint par un
     * contrôle qui MENT, ce qui est pire.
     *
     * Voir `utils/screeningGuard.js` pour les trois régimes et l'échappatoire
     * d'incident.
     */
    try {
      const { assertScreeningReady } = require("./utils/screeningGuard");
      assertScreeningReady(process.env, logger);
    } catch (err) {
      logger.error(`❌ Démarrage refusé — ${err?.message || err}`);
      process.exit(1);
    }

    const providerReport = describeProviderRails();
    for (const line of formatProviderRailsReport(providerReport)) {
      if (line.includes("❌")) logger.error(line);
      else if (line.includes("⚠️")) logger.warn(line);
      else logger.info(line);
    }

    if (!providerReport.ok) {
      assertProviderRails();
    }

    /**
     * L'état simulé/réel des rails devient OBSERVABLE en continu, et pas
     * seulement dans une ligne de journal au démarrage.
     *
     * `provider_rails_mocked > 0` en production attrape le cas où quelqu'un a
     * posé `ALLOW_PROVIDER_MOCK_IN_PRODUCTION=true` « le temps d'un test » et
     * l'a oublié — un rail qui accepte les ordres sans jamais payer.
     */
    getTxMetricsInstance().setRailModes(providerReport);

    /**
     * ── TARIFICATION : LA DÉPENDANCE NE REMONTE PLUS ──────────────────────
     *
     * Jusqu'au 2026-09-10, ce bloc contrôlait `GATEWAY_URL` et annonçait :
     * « GATEWAY_URL absente ⇒ toute transaction nécessitant un devis échouera
     * en 503 ». C'était exact, et c'était le symptôme d'un défaut
     * d'architecture : **le moteur d'argent dépendait du bord**. Une panne ou
     * un redémarrage de la passerelle arrêtait les virements de l'intérieur.
     *
     * Le domaine des prix appartient désormais à Tx-Core (`services/pricing/`,
     * base `MONGO_URI_PRICING`) et le devis est un appel de fonction. Ce qui
     * doit être annoncé au démarrage n'est donc plus l'URL de la passerelle,
     * mais la présence de la BASE des barèmes — la nouvelle dépendance réelle.
     *
     * Le contrôle vit dans `config/db.js`, au moment de l'ouverture de la
     * connexion, parce que c'est là qu'on sait si elle a abouti. En dire quoi
     * que ce soit ici serait le répéter sans le vérifier.
     *
     * Règle B.6 : on annonce ce qui est mesuré, avec sa conséquence — et on
     * cesse d'annoncer ce qui n'est plus vrai.
     */
    if (String(process.env.GATEWAY_URL || "").trim()) {
      logger.info(
        "ℹ️ GATEWAY_URL renseignée — elle ne sert plus à la tarification " +
          "(devis calculés localement depuis le 2026-09-10). Les autres usages " +
          "de cette variable restent inchangés."
      );
    }

    const providerWebhookRoutes = require("./routes/providerWebhookRoutes");
    const transactionRoutes = require("./routes/transactionsRoutes");
    const notificationRoutes = require("./routes/notificationRoutes");
    const payRoutes = require("./routes/pay");

    const internalPaymentsRoutes = require("./routes/internalPaymentsRoutes");
    const internalTxRoutes = require("./routes/internalTransactions.routes");
    const internalWalletRoutes = require("./routes/internalWallets.routes");
    const internalReferralRoutes = require("./routes/internalReferralRoutes");
    const internalCancelRefundRoutes = require("./routes/internalCancelRefund.routes");

    const cagnotteSettlementRoutes = require("./routes/cagnotteSettlementRoutes");
    const cagnotteVaultSettlementRoutes = require("./routes/cagnotteVaultSettlementRoutes");
    const cagnotteClosureFeesRoutes = require("./routes/cagnotteClosureFeesRoutes");
    const cagnotteExternalSettlementRoutes = require("./routes/cagnotteExternalSettlementRoutes");
    const collectionRoutes = require("./routes/collectionRoutes");
    const depositPhoneVerificationRoutes = require("./routes/depositPhoneVerification.routes");
    const pricingRoutes = require("./routes/pricingRoutes");
    const pricingRulesRoutes = require("./routes/pricingRulesRoutes");
    const pricingChangeRequestsRoutes = require("./routes/pricingChangeRequestsRoutes");
    const limitsRoutes = require("./routes/limitsRoutes");
    const limitPoliciesRoutes = require("./routes/limitPoliciesRoutes");
    const feesRoutes = require("./routes/feesRoutes");
    const fxRulesRoutes = require("./routes/fxRulesRoutes");
    const exchangeRatesRoutes = require("./routes/exchangeRatesRoutes");

    const internalAdminTransactionsRoutes = require("./routes/internalAdminTransactions.routes");

    // Webhooks AVANT sanitizers.
    /**
     * Aucun prestataire réel ne parle à l'environnement de simulation : ses
     * rappels y sont livrés en interne (`sandboxSettlementWorker`). L'adresse
     * n'y existe pas.
     */
    app.use(
      "/webhooks/providers",
      (req, res, next) =>
        APP_ENV === "sandbox"
          ? res.status(404).json({ success: false, message: "Ressource introuvable." })
          : next(),
      providerWebhookRoutes
    );

    // Sanitizers APRÈS webhooks.
    mountSanitizers();

    /**
     * IMPORTANT :
     * Les routes admin back-office doivent rester dans le backend principal.
     * tx-core expose seulement des routes internes sécurisées pour les opérations financières.
     *
     * Endpoint :
     * POST /api/v1/internal/transactions/:transactionId/cancel-refund
     */
    app.use("/api/v1", internalCancelRefundRoutes);
    app.use("/api/v1", internalAdminTransactionsRoutes);

    logger.info(
      "🔐 Internal admin transactions: /api/v1/internal/admin/transactions"
    );

    // Public / user.
    app.use("/api/v1/transactions", transactionRoutes);

    /**
     * Mode simulation (2026-10-06) — outils du compte sandbox, page 3DS de
     * test (passerelle seule) et provisionnement (backend principal seul).
     * Voir `services/sandbox/` et `utils/accountMode.js`.
     */
    app.use("/api/v1/sandbox", require("./routes/sandboxRoutes"));
    app.use("/api/v1/internal/sandbox", require("./routes/internalSandboxRoutes"));

    /**
     * Réclamation d'un transfert par son destinataire (2026-11-04) : le lien
     * reçu par SMS, le code et la réponse de sécurité. Passerelle seule.
     * Voir `services/transferClaims/`.
     */
    app.use("/api/v1/transfer-claims", require("./routes/transferClaimRoutes"));

    /**
     * Nom du titulaire d'un numéro, vérifié auprès de l'opérateur et montré
     * MASQUÉ à l'expéditeur avant l'envoi (décision du 2026-12-12). JWT de
     * l'utilisateur, plafond par compte ; aucun argent ne bouge. Voir
     * `services/payoutRecipients/`.
     */
    app.use("/api/v1/payout-recipients", require("./routes/payoutRecipientsRoutes"));

    app.use("/api/v1/notifications", protect, notificationRoutes);
    app.use("/api/v1/pay", protect, payRoutes);

    // Internal.
    app.use("/api/v1/internal", internalTxRoutes);

    /**
     * `POST /api/v1/internal/wallets/ensure` — le backend principal DEMANDE un
     * portefeuille, Tx-Core l'écrit.
     *
     * Il écrivait auparavant lui-même dans `tx_wallet_balances`, avec un schéma
     * qui déclare `amount` en `Number` là où le propriétaire le déclare en
     * `Decimal128` : toute écriture y stockait un flottant sous un champ lu
     * comme décimal exact (invariant 12).
     */
    app.use("/api/v1/internal", internalWalletRoutes);
    app.use("/api/v1/internal-payments", internalPaymentsRoutes);
    app.use("/api/v1/internal/referral", internalReferralRoutes);

    // Cagnotte settlements.
    app.use("/api/v1/cagnotte", cagnotteSettlementRoutes);
    app.use("/api/v1/cagnotte", cagnotteVaultSettlementRoutes);
    app.use("/api/v1/cagnotte", cagnotteClosureFeesRoutes);

    /**
     * Participation par lien public. Montée sur le MÊME préfixe que ses trois
     * voisines, avec un chemin propre (`/external-participation/settle`) : la
     * parenté se lit dans l'URL, et la garde de jeton interne est la même.
     */
    app.use("/api/v1/cagnotte", cagnotteExternalSettlementRoutes);

    /**
     * ── ENCAISSEMENTS ENTRANTS ────────────────────────────────────────────
     *
     * `POST /api/v1/collections/initiate` — l'argent qui ENTRE, depuis un payeur
     * qui n'a pas de compte PayNoval.
     *
     * ⚠️ Ce chemin n'écrit RIEN au grand livre. Il demande à un prestataire de
     * prélever, et rend `pending`. Le grand livre est écrit au rappel signé,
     * par `/api/v1/cagnotte/external-participation/settle` (règle B.3).
     */
    app.use("/api/v1/collections", collectionRoutes);

    /**
     * ── CONFIANCE D'UN NUMÉRO DE DÉPÔT ────────────────────────────────────
     *
     * Descendue du bord le 2026-09-10. Le contrôle qui AUTORISE un encaissement
     * appartient au moteur qui déplace l'argent, comme l'AML avant lui.
     *
     * ⚠️ Le chemin est celui que l'application mobile appelle DÉJÀ. Il rendait
     * 404 : le bord ne montait pas sa route native (353 l. de contrôleur
     * référencées par aucun fichier) et ne relayait pas le préfixe. Un dépôt
     * vers un numéro tiers ne pouvait donc jamais être débloqué — le 403 du
     * contrôle citait trois routes inexistantes.
     */
    app.use("/api/v1/phone-verification", depositPhoneVerificationRoutes);

    /**
     * ── TARIFICATION ──────────────────────────────────────────────────────
     *
     * Déplacée depuis l'API Gateway le 2026-09-10. La passerelle expose
     * `/api/v1/pricing/*` au monde et relaie ici ; Tx-Core, lui, n'appelle plus
     * aucune route de devis — il utilise `services/pricing/quoteService` en
     * direct.
     *
     * ⚠️ C'est ce qui referme l'inversion de dépendance : le moteur d'argent
     * appelait le bord pour connaître ses prix, et une panne de la passerelle
     * arrêtait les virements de l'intérieur.
     */
    app.use("/api/v1/pricing", pricingRoutes);
    app.use("/api/v1/pricing-rules", pricingRulesRoutes);
    app.use("/api/v1/pricing-change-requests", pricingChangeRequestsRoutes);

    /**
     * ── PLAFONDS (2026-10-17) ─────────────────────────────────────────────
     *
     * Par opération, 24 h et 30 jours glissants (`services/limits/`).
     * `/limits` : le client lit ses plafonds — les mêmes chiffres que ceux que
     * l'AML applique. `/limit-policies` : interne, quatre yeux.
     */
    app.use("/api/v1/limits", limitsRoutes);
    app.use("/api/v1/promotions", require("./routes/promotionsRoutes"));
    app.use("/api/v1/limit-policies", limitPoliciesRoutes);
    app.use("/api/v1/fees", feesRoutes);
    app.use("/api/v1/fx-rules", fxRulesRoutes);
    app.use("/api/v1/exchange-rates", exchangeRatesRoutes);

    app.get("/api/v1/health", (_req, res) =>
      res.status(200).json({
        status: "ok",
        timestamp: new Date().toISOString(),
      })
    );

    // Démarrage des workers après la connexion DB et le montage des routes.
    /**
     * Service control (docs/architecture/service-control.md §7): first read of
     * the state on the Users connection, announced with its consequence.
     */
    try {
      const scView = await require("./services/serviceControl/runtime").getStore().ready(3000);
      if (scView.status === "unavailable") {
        logger.error(
          "🛑 Contrôle de service : état ILLISIBLE au démarrage — opérations d'argent REFUSÉES " +
            "(SERVICE_STATUS_UNAVAILABLE) jusqu'à la première lecture réussie ; lecture et annulations ouvertes"
        );
      } else {
        const actifs = (scView.snapshot?.states || []).length;
        logger.info(
          `🧭 Contrôle de service actif (révision ${scView.revision}) — ${actifs} périmètre(s) hors OPERATIONAL ; ` +
            "état relu toutes les 5 s sur la base Users, appliqué à chaque opération d'argent"
        );
      }
    } catch (scErr) {
      logger.error("🛑 Contrôle de service : initialisation en échec — opérations d'argent refusées par le garde", {
        message: scErr?.message,
      });
    }

    autoCancelWorker = startAutoCancelWorker();

    // Rappels prestataire simulés : démarré seulement si la simulation est
    // ouverte, et le démarrage le dit dans les deux cas (règle B.6).
    sandboxSettlementWorker = require("./services/sandbox/sandboxSettlementWorker")
      .startSandboxSettlementWorker();
    referralOutboxWorker = startReferralWorker();

    /**
     * ══════════════════════════════════════════════════════════════════════
     * LE RELAIS D'ÉVÉNEMENTS — LA MOITIÉ PRODUCTRICE DU BUS
     * ══════════════════════════════════════════════════════════════════════
     *
     * Il lit `domain_events` (écrit DANS les transactions du moteur) et publie
     * sur le flux Redis. Il ne décide rien : il transporte.
     *
     * ⚠️ IL TOURNE DANS CE PROCESSUS — ET, DEPUIS LE 2026-09-23, LES
     * CONSOMMATEURS AUSSI PAR DÉFAUT.
     *
     * Le relais appartient au producteur — il lit la base du moteur, et le
     * faire tourner ailleurs ferait sortir cette lecture de son propriétaire.
     *
     * Les consommateurs devaient avoir leur propre processus
     * (`workers/*.js`), pour qu'une surveillance qui s'effondre n'emporte pas
     * le moteur d'argent. Mais cette séparation supposait un service
     * d'hébergement par processus, et l'hébergement réel n'en a pas (Render :
     * trois web services, background worker payant). Mesuré : les quatre
     * consommateurs n'avaient JAMAIS tourné — aucune notification de
     * transaction, aucune surveillance AML asynchrone. Une séparation qui
     * n'existe pas en production ne protège rien : voir
     * `services/events/inlineConsumers.js`, et `EVENT_CONSUMERS_INLINE=false`
     * pour revenir au mode séparé.
     *
     * C'est l'étape vers le service `Risk/AML` du schéma cible : processus
     * séparé d'abord, dépôt séparé ensuite. L'inverse — extraire le dépôt avant
     * d'avoir séparé le processus — oblige à inventer un contrat réseau avant
     * de savoir ce qu'il doit porter.
     *
     * ⚠️ Sans Redis, le relais tourne À VIDE et ne marque RIEN comme publié :
     * les événements s'accumulent en base, intacts, et repartent dès que le
     * transport revient. Il ne perd rien en silence.
     */
    try {
      const relais = require("./services/events/relay");
      const fluxEv = require("./services/events/stream");

      if (!fluxEv.clientOuNull()) {
        logger.warn(
          "⚠️ Bus d'événements SANS TRANSPORT (Redis absent) — CONSÉQUENCE : " +
            "les événements de domaine s'accumulent dans `domain_events` et " +
            "AUCUN consommateur ne les reçoit. La surveillance AML asynchrone " +
            "est donc à l'arrêt. Rien n'est perdu : tout repart au retour de Redis."
        );
      }

      eventRelay = relais.start({ logger });

      /**
       * ⚠️ LE CONTRÔLE DÉMARRE AVEC LE RELAIS, ET S'ANNONCE AUSSITÔT.
       *
       * Le relais publie ; ce contrôle vérifie que quelqu'un LIT. Sans lui, un
       * consommateur jamais déployé est invisible : le relais publie avec
       * succès, `/readyz` est vert, et le client ne reçoit rien. Un consommateur
       * absent ne rend PAS `/readyz` rouge — le moteur d'argent ne doit pas
       * s'arrêter parce qu'une notification est en retard.
       */
      busHealthMonitor = busHealth.start({ logger });

      /**
       * CONSOMMATEURS DANS CE PROCESSUS — voir l'en-tête du bloc.
       *
       * Après le relais, pas avant : ils lisent ce qu'il publie, avec le même
       * client Redis (aucune lecture bloquante, donc aucun gel des autres
       * commandes). `start` ne lève jamais : un consommateur qui ne s'abonne
       * pas n'empêche pas le moteur d'argent de servir.
       */
      require("./services/events/inlineConsumers")
        .start({ logger })
        .then((h) => {
          inlineConsumers = h;
        })
        .catch((err) =>
          logger.error("❌ Consommateurs du bus non démarrés dans ce processus", {
            message: err?.message || err,
          })
        );
    } catch (err) {
      logger.error("❌ Relais d'événements non démarré", {
        message: err?.message || err,
        consequence:
          "aucun événement de domaine ne sera publié ; la surveillance de " +
          "conformité et tout consommateur en aval sont aveugles",
      });
    }

    /**
     * RÉCONCILIATION PLANIFIÉE.
     *
     * Le service de réconciliation existait déjà et n'était déclenché que par
     * `npm run reconcile:transactions`, à la main. Il tourne désormais seul, un
     * seul exécutant par fenêtre (verrou Mongo), et consigne chaque exécution
     * dans `reconciliation_runs`.
     *
     * ⚠️ Il ne CORRIGE rien — il lit, compare et signale. Voir l'en-tête de
     * `services/reconciliation/transactionReconciliationService.js`.
     *
     * Désactivable par `RECONCILIATION_WORKER=false` (par exemple si un service
     * dédié s'en charge).
     */
    reconciliationWorker = startReconciliationWorker();

    /**
     * ⚠️ CELUI-CI DÉPLACE DE L'ARGENT — ACTIF DÈS QU'UN RAIL RÉEL TOURNE.
     *
     * Il termine des règlements que nous avions DÉJÀ acceptés : des rappels
     * prestataire authentifiés dont le traitement s'est interrompu, et que plus
     * personne ne réémettra. Sans lui, ces événements restent dans le registre,
     * signalés par la réconciliation et corrigés à la main.
     *
     * La distinction avec le worker ci-dessus est nette :
     *   - la réconciliation DÉDUIT des écarts et ne corrige rien ;
     *   - le rejeu ACHÈVE un engagement déjà pris.
     *
     * `SETTLEMENT_REPLAY_WORKER=false` l'éteint. Le rejeu reste disponible à la
     * demande (`npm run replay:settlements`,
     * avec `--dry-run` pour voir sans agir).
     */
    settlementReplayWorker = startSettlementReplayWorker();

    /**
     * REPRISE DES ORDRES MONERAILS (2026-12-14) — `services/monerails/monerailsSync.js`.
     * Active dès que Monerails exécute le mobile money et que son API est prête ;
     * le démarrage dit sinon pourquoi elle ne tourne pas, et la conséquence.
     * Interrupteur : `MONERAILS_SYNC_WORKER=false`.
     */
    try {
      monerailsSyncWorker = startMonerailsSyncWorker();
    } catch (err) {
      logger.error(`❌ Reprise Monerails non démarrée : ${err?.message || err}`);
    }

    /**
     * Télévirements internationaux à déclarer à CANAFE (2026-12-16) : détection
     * en lecture seule, obligations créées pour le back-office (quatre-yeux,
     * référence officielle). Interrupteur : `REGULATORY_EFTR_WORKER=false`.
     */
    try {
      eftrScanWorker = startEftrScanWorker({ logger });
    } catch (err) {
      logger.error(`❌ Détection des déclarations CANAFE non démarrée : ${err?.message || err} — CONSÉQUENCE : aucun télévirement à déclarer n'est signalé.`);
    }

    app.use((_req, res) =>
      res.status(404).json({
        success: false,
        error: "Ressource non trouvée",
      })
    );

    /**
     * Gestionnaire d'erreurs Sentry — APRÈS les routes, AVANT `errorHandler`.
     *
     * L'ordre n'est pas cosmétique : `errorHandler` rend une réponse et clôt
     * la requête. Monté après lui, Sentry ne verrait jamais l'erreur.
     *
     * `setupExpressErrorHandler` rend `true` seulement s'il a réellement été
     * monté — on le JOURNALISE plutôt que de le supposer. C'est exactement ce
     * qui manquait au code précédent : il ne montait rien et n'en disait rien.
     */
    if (setupSentryExpressErrorHandler(app)) {
      logger.info("[errorTracking] gestionnaire d'erreurs Express monté");
    }

    app.use(errorHandler);

    server = app.listen(config.port, () => {
      logger.info(`🚀 Service démarré sur ${config.port} (${config.env})`);
      logger.info("📘 Docs: /docs  —  Spec: /openapi.yaml /openapi.json");
      logger.info("🔐 Webhooks providers: /webhooks/providers/:rail/:provider");
      logger.info(
        "🔐 Internal cancel/refund: /api/v1/internal/transactions/:transactionId/cancel-refund"
      );
      logger.info(
        "💰 Cagnotte TX settlement: /api/v1/cagnotte/participation/settle"
      );
      logger.info(
        "💰 Cagnotte close TX settlement: /api/v1/cagnotte/closure-fees/settle"
      );
      logger.info(
        "🏦 Cagnotte Vault TX settlement: /api/v1/cagnotte/vault-withdrawals/settle"
      );
    });
  } catch (err) {
    logger.error("Échec démarrage:", err);
    process.exit(1);
  }
}

bootstrap();

// ─────────────────────────────────────────────────────────────
// Robustesse process
// ─────────────────────────────────────────────────────────────
process.on("unhandledRejection", (reason) => {
  logger.error("unhandledRejection:", reason);
});

process.on("uncaughtException", (err) => {
  logger.error("uncaughtException:", err);
  process.exit(1);
});

let stopping = false;

const graceful = async (signal) => {
  if (stopping) return;
  stopping = true;

  /**
   * Délai MAXIMUM (2026-12-24). `server.close` attend la dernière connexion :
   * un client qui garde la sienne ouverte retenait l'arrêt sans fin, et
   * l'hébergeur finissait par tuer le processus sans prévenir.
   */
  const limitMs = Math.max(5000, Number(process.env.SHUTDOWN_TIMEOUT_MS || 25000));
  setTimeout(() => {
    logger.error(`[${signal}] Arrêt forcé après ${limitMs} ms`, {
      consequence: "requêtes encore ouvertes coupées ; les baux et reprises prennent le relais",
    });
    process.exit(1);
  }, limitMs).unref();

  /**
   * VIDAGE AVANT FERMETURE.
   *
   * `/readyz` bascule en 503 d'abord : le répartiteur retire l'instance de la
   * rotation pendant que les requêtes en cours se terminent. Sur ce service,
   * couper une requête en vol veut dire interrompre un mouvement d'argent au
   * milieu — le pire moment possible.
   */
  try {
    readiness.beginDraining();
    await new Promise((r) => setTimeout(r, Number(process.env.DRAIN_DELAY_MS || 5000)));
  } catch (err) {
    logger.warn("Erreur pendant le vidage", { message: err?.message || err });
  }

  try {
    logger.info(`[${signal}] Arrêt en cours…`);

    try {
      autoCancelWorker?.stop?.();
      sandboxSettlementWorker?.stop?.();
      logger.info("⏱️ Auto-cancel TX worker arrêté");
    } catch (err) {
      logger.warn("Erreur arrêt auto-cancel TX worker", {
        message: err?.message || err,
      });
    }

    try {
      reconciliationWorker?.stop?.();
      settlementReplayWorker?.stop?.();
      monerailsSyncWorker?.stop?.();
      eftrScanWorker?.stop?.();
    } catch (err) {
      logger.warn("Erreur arrêt worker de réconciliation", {
        message: err?.message || err,
      });
    }

    try {
      referralOutboxWorker?.stop?.();
      logger.info("🎁 Worker parrainage arrêté");
    } catch (err) {
      logger.warn("Erreur arrêt worker parrainage", {
        message: err?.message || err,
      });
    }

    try {
      eventRelay?.stop?.();
      inlineConsumers?.stop?.();
      busHealthMonitor?.stop?.();
      logger.info("📨 Relais d'événements arrêté");
    } catch (err) {
      logger.warn("Erreur arrêt relais d'événements", {
        message: err?.message || err,
      });
    }

    if (server) {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections?.();
      });
      logger.info("HTTP server fermé");
    }

    try {
      if (redisClient) {
        await redisClient.quit();
      }
    } catch (_) {}

    await shutdownTelemetry();
    process.exit(0);
  } catch (e) {
    logger.error("Erreur shutdown:", e);
    process.exit(1);
  }
};

process.on("SIGTERM", () => graceful("SIGTERM"));
process.on("SIGINT", () => graceful("SIGINT"));