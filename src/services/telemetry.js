"use strict";

/**
 * JOURNAUX REGROUPÉS ET SUIVI D'UNE DEMANDE À TRAVERS LES SERVICES (2026-12-25).
 *
 * Standard OpenTelemetry, comme Monzo ou Stripe : une demande garde le même
 * numéro de la passerelle à Tx-Core, avec le temps passé à chaque étape, et
 * chaque ligne de journal porte ce numéro. Reçu par Better Stack ; un autre
 * outil se branche en changeant deux variables :
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT = https://<hôte d'ingestion>
 *   OTEL_EXPORTER_OTLP_HEADERS  = Authorization=Bearer%20<jeton de source>
 *
 * Sans elles : rien ne change, et le démarrage le dit.
 *
 * RIEN DE SENSIBLE NE SORT (règle B.4). Une étape ne garde que les attributs de
 * `KEPT` : ni adresse complète (elle peut porter un jeton), ni valeur Mongo, ni
 * en-tête, ni corps. Un journal repasse par le masquage, par clé puis par valeur,
 * et perd l'adresse du visiteur : elle reste dans les journaux du service.
 *
 * Le numéro de suivi ne part qu'à NOS services, jamais à un prestataire, et la
 * passerelle ignore celui qu'un client lui envoie.
 *
 * ⚠️ `startTelemetry` se lance AVANT `require("express")` : les outils se
 * branchent au chargement des modules.
 * ⚠️ Fichier IDENTIQUE dans les trois services (`api-paynoval/test/appEnv.test.js`).
 */

const net = require("node:net");
const util = require("node:util");

const { APP_ENV } = require("./appEnv");
const { redactLogString, redactLogValue } = require("../utils/logRedaction");
const { redactSensitive } = require("../utils/redactSensitive");
const { releaseId } = require("../utils/releaseId");

const REQUEST_ID = "paynoval.request_id";

/** Attributs conservés, anciens et nouveaux noms du standard. Tout le reste est effacé. */
const KEPT = new Set([
  "http.method",
  "http.request.method",
  "http.route",
  "http.status_code",
  "http.response.status_code",
  "net.peer.name",
  "server.address",
  "error.type",
  "db.system",
  "db.system.name",
  "db.operation",
  "db.operation.name",
  "db.mongodb.collection",
  "db.collection.name",
  REQUEST_ID,
]);
const HOST_ATTRIBUTES = ["server.address", "net.peer.name"];

/** Variables qui portent l'adresse de l'un de NOS services. */
const OWN_SERVICE_VARIABLES = Object.freeze([
  "API_GATEWAY_URL",
  "BACKEND_PRINCIPAL_URL",
  "GATEWAY_URL",
  "PAYNOVAL_SERVICE_URL",
  "PRINCIPAL_API_BASE_URL",
  "PRINCIPAL_URL",
  "SERVICE_PAYNOVAL_URL",
  "TRANSACTIONS_API_BASE_URL",
  "TRANSACTIONS_SERVICE_URL",
  "TRANSACTION_CORE_URL",
  "TXCORE_URL",
  "TX_API_BASE_URL",
  "TX_CORE_API_BASE_URL",
  "TX_CORE_BASE_URL",
  "TX_CORE_INTERNAL_URL",
  "TX_CORE_URL",
]);

/** Sondes et canal temps réel : beaucoup de bruit, rien à suivre. */
const IGNORED_PATHS = /^\/(healthz|readyz|livez|health|metrics|socket\.io)(\/|\?|$)/;

const SEVERITY = Object.freeze({ error: 17, warn: 13, info: 9 });
const MAX_BODY = 8000;
const SHUTDOWN_MS = 2000;
const FAILURE_NOTICE_MS = 10 * 60 * 1000;

const OFF = Object.freeze({ enabled: false, emitLog() {}, shutdown: async () => {} });
let current = OFF;

/* ── Règles pures ─────────────────────────────────────────────────────────── */

const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

const ownHosts = (env = process.env) =>
  new Set(OWN_SERVICE_VARIABLES.map((name) => hostOf(env[name])).filter(Boolean));

/** Actif ou non, et pourquoi. Un jeton en clair sur le réseau est refusé. */
function readSettings(env = process.env) {
  const endpoint = String(env.OTEL_EXPORTER_OTLP_ENDPOINT || "").trim();
  if (!endpoint) return { enabled: false, reason: "OTEL_EXPORTER_OTLP_ENDPOINT absente" };

  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { enabled: false, wrong: true, reason: "OTEL_EXPORTER_OTLP_ENDPOINT illisible (attendu : https://…)" };
  }
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) return { enabled: false, wrong: true, reason: "OTEL_EXPORTER_OTLP_ENDPOINT doit être en https" };
  if (!env.OTEL_EXPORTER_OTLP_HEADERS && !local) return { enabled: false, wrong: true, reason: "OTEL_EXPORTER_OTLP_HEADERS absente (jeton de source)" };

  // Part des demandes suivies. Illisible ⇒ tout suivre : un oubli se voit, un trou non.
  const ratio = Number(env.OTEL_TRACES_SAMPLER_ARG || 1);
  return { enabled: true, host: url.hostname, ratio: ratio >= 0 && ratio <= 1 ? ratio : 1 };
}

/** Efface d'une étape tout ce qui n'est pas explicitement permis. */
function scrubSpan(span) {
  const attributes = span.attributes || {};
  const isDatabase = Boolean(attributes["db.system"] || attributes["db.system.name"]);
  for (const key of Object.keys(attributes)) {
    if (!KEPT.has(key) || (isDatabase && HOST_ATTRIBUTES.includes(key))) delete attributes[key];
  }
  for (const event of span.events || []) event.attributes = redactLogValue(event.attributes || {});
  if (span.status?.message) span.status.message = redactLogString(span.status.message);
  return span;
}

/** L'adresse d'une personne n'a pas à quitter nos serveurs pour qu'on suive sa demande. */
const maskAddresses = (text) =>
  text
    .replace(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g, "[ip]")
    .replace(/[0-9a-f:]{3,39}/gi, (part) => (net.isIPv6(part) ? "[ip]" : part));

const safeText = (text) => maskAddresses(redactLogString(text)).slice(0, MAX_BODY);

/** Métadonnées d'une ligne, sérialisables et masquées. Illisibles ⇒ le dire. */
function safeAttributes(meta) {
  try {
    return JSON.parse(maskAddresses(JSON.stringify(redactLogValue(redactSensitive(JSON.parse(JSON.stringify(meta)))))));
  } catch {
    return { telemetry_note: "métadonnées non sérialisables" };
  }
}

/** W3C `traceparent`, limité à nos services dans les deux sens. */
function createPropagator({ inner, getSpan, hosts, acceptIncoming }) {
  return {
    inject(context, carrier, setter) {
      const attributes = getSpan(context)?.attributes || {};
      if (HOST_ATTRIBUTES.some((name) => hosts.has(attributes[name]))) inner.inject(context, carrier, setter);
    },
    extract: (context, carrier, getter) => (acceptIncoming ? inner.extract(context, carrier, getter) : context),
    fields: () => inner.fields(),
  };
}

/* ── Démarrage ────────────────────────────────────────────────────────────── */

/** Une panne de l'outil se signale, sans remplir les journaux ni passer par lui. */
function failureNotifier(write = (line) => process.stderr.write(line)) {
  let last = 0;
  return (error) => {
    if (Date.now() - last < FAILURE_NOTICE_MS) return;
    last = Date.now();
    write(`[telemetry] envoi impossible : ${redactLogString(error?.message || error)} — les journaux restent dans ce service\n`);
  };
}

function build({ service, acceptIncoming, settings, env }) {
  const api = require("@opentelemetry/api");
  const core = require("@opentelemetry/core");
  const { registerInstrumentations } = require("@opentelemetry/instrumentation");
  const { resourceFromAttributes } = require("@opentelemetry/resources");
  const traces = require("@opentelemetry/sdk-trace-node");
  const { BatchLogRecordProcessor, LoggerProvider } = require("@opentelemetry/sdk-logs");
  const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-proto");
  const { OTLPLogExporter } = require("@opentelemetry/exporter-logs-otlp-proto");
  const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");
  const { ExpressInstrumentation, ExpressLayerType } = require("@opentelemetry/instrumentation-express");
  const { MongoDBInstrumentation } = require("@opentelemetry/instrumentation-mongodb");
  const { IORedisInstrumentation } = require("@opentelemetry/instrumentation-ioredis");
  const { UndiciInstrumentation } = require("@opentelemetry/instrumentation-undici");

  core.setGlobalErrorHandler(failureNotifier());

  const resource = resourceFromAttributes({
    "service.name": service,
    "service.version": String(releaseId(env) || "inconnue"),
    "deployment.environment.name": APP_ENV,
  });

  const batch = new traces.BatchSpanProcessor(new OTLPTraceExporter());
  // Même tirage dans tous les services pour un même numéro : jamais une demande à moitié suivie.
  const sampler = new traces.TraceIdRatioBasedSampler(settings.ratio);
  const tracerProvider = new traces.NodeTracerProvider({
    resource,
    sampler: new traces.ParentBasedSampler({ root: sampler, remoteParentSampled: sampler, remoteParentNotSampled: sampler }),
    spanProcessors: [
      {
        onStart: (span, context) => batch.onStart(span, context),
        onEnd: (span) => batch.onEnd(scrubSpan(span)),
        forceFlush: () => batch.forceFlush(),
        shutdown: () => batch.shutdown(),
      },
    ],
  });
  tracerProvider.register({
    propagator: createPropagator({
      inner: new core.W3CTraceContextPropagator(),
      getSpan: api.trace.getSpan,
      hosts: ownHosts(env),
      acceptIncoming,
    }),
  });

  registerInstrumentations({
    tracerProvider,
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) => IGNORED_PATHS.test(request.url || ""),
        // `request.id` : le numéro montré au client dans un message d'erreur.
        applyCustomAttributesOnSpan: (span, request) => request?.id && span.setAttribute(REQUEST_ID, String(request.id)),
      }),
      // ⚠️ Ne pas ignorer les routeurs : leur préfixe s'empilerait dans le nom de la route.
      new ExpressInstrumentation({ ignoreLayersType: [ExpressLayerType.MIDDLEWARE, ExpressLayerType.REQUEST_HANDLER] }),
      new MongoDBInstrumentation(),
      new IORedisInstrumentation(),
      new UndiciInstrumentation({ requireParentforSpans: true }),
    ],
  });

  const loggerProvider = new LoggerProvider({
    resource,
    processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })],
  });
  const logs = loggerProvider.getLogger(service);

  return {
    enabled: true,
    emitLog(level, body, meta) {
      if (!SEVERITY[level]) return;
      logs.emit({
        severityNumber: SEVERITY[level],
        severityText: level.toUpperCase(),
        body: safeText(body),
        attributes: meta ? safeAttributes(meta) : {},
      });
    },
    shutdown: () => Promise.allSettled([tracerProvider.shutdown(), loggerProvider.shutdown()]),
  };
}

/** `console.*` contourne winston : ses lignes partent d'ici, déjà masquées. */
function forwardConsole(emitLog, target = console) {
  for (const [method, level] of [["log", "info"], ["info", "info"], ["warn", "warn"], ["error", "error"]]) {
    const original = target[method];
    target[method] = function forwarded(...args) {
      emitLog(level, util.format(...args.map((arg) => redactLogValue(arg))));
      return original.apply(this, args);
    };
  }
}

/**
 * @param {string}  service         nom affiché dans l'outil
 * @param {boolean} [publicEntry]   vrai pour la passerelle : aucun numéro reçu n'est cru
 */
function startTelemetry({ service, publicEntry = false, env = process.env }) {
  const settings = readSettings(env);
  const off = (reason, log) => {
    log(`[telemetry] INACTIF : ${reason}. CONSÉQUENCE : pour suivre une demande, il faut ouvrir les journaux de chaque service.`);
    return false;
  };
  if (current.enabled) return true;
  if (!settings.enabled) return off(settings.reason, settings.wrong ? console.warn : console.log);

  try {
    current = build({ service, acceptIncoming: !publicEntry, settings, env });
  } catch (err) {
    // L'outil de suivi n'arrête jamais un service de paiement.
    return off(`démarrage impossible (${redactLogString(err?.message || err)})`, console.warn);
  }
  forwardConsole(current.emitLog);
  console.log(
    `[telemetry] actif : ${service} → ${settings.host}, ${Math.round(settings.ratio * 100)} % des demandes suivies, ` +
      `${ownHosts(env).size} de nos services reconnus`
  );
  return true;
}

/** Branche un journal winston. Sans effet si le suivi est inactif. */
function connectLogger(logger, winston = require("winston")) {
  if (!current.enabled) return;

  const transport = new winston.Transport();
  transport.log = (info, next) => {
    const { level, message, stack, timestamp, service, ...meta } = info;
    current.emitLog(
      info[Symbol.for("level")] || level,
      stack || (typeof message === "string" ? message : util.format(message)),
      Object.keys(meta).length ? meta : null
    );
    next();
  };
  logger.add(transport);
}

/** Envoie ce qui reste avant l'arrêt, sans jamais le retarder plus de deux secondes. */
const shutdownTelemetry = () =>
  Promise.race([current.shutdown(), new Promise((resolve) => setTimeout(resolve, SHUTDOWN_MS).unref())]);

module.exports = {
  connectLogger,
  createPropagator,
  failureNotifier,
  forwardConsole,
  ownHosts,
  readSettings,
  safeAttributes,
  safeText,
  scrubSpan,
  shutdownTelemetry,
  startTelemetry,
};
