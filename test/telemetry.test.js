"use strict";

/** Ce qui sort vers l'outil de suivi, et vers qui part le numéro de suivi. Aucune connexion. */

const test = require("node:test");
const assert = require("node:assert/strict");

const telemetry = require("../src/services/telemetry");

const ENDPOINT = "https://ingest.example.test";
const HEADERS = "Authorization=Bearer%20x";

test("sans variable, ou mal réglé : inactif, avec la raison", () => {
  const off = (env) => {
    const settings = telemetry.readSettings(env);
    assert.equal(settings.enabled, false);
    return settings;
  };
  assert.match(off({}).reason, /absente/);
  assert.equal(off({}).wrong, undefined);
  assert.match(off({ OTEL_EXPORTER_OTLP_ENDPOINT: "pas une adresse" }).reason, /illisible/);
  // Le jeton voyagerait en clair.
  assert.match(off({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://ingest.example.test", OTEL_EXPORTER_OTLP_HEADERS: HEADERS }).reason, /https/);
  assert.match(off({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }).reason, /HEADERS/);
});

test("actif : part des demandes suivies, une valeur illisible suit tout", () => {
  const ratio = (value) =>
    telemetry.readSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: HEADERS, OTEL_TRACES_SAMPLER_ARG: value }).ratio;
  assert.equal(ratio("0.1"), 0.1);
  for (const value of [undefined, "", "abc", "5", "-1"]) assert.equal(ratio(value), 1, String(value));
});

test("une étape ne garde que les attributs permis", () => {
  const span = {
    attributes: {
      "http.method": "GET",
      "http.route": "/verify-email/:token",
      "http.status_code": 200,
      "http.url": "https://x.test/verify-email/JETON?code=123456",
      "http.target": "/verify-email/JETON",
      "url.query": "phone=%2B2250700000001",
      "http.user_agent": "Mozilla",
      "client.address": "41.0.0.1",
      "net.peer.name": "tx-core.test",
      "paynoval.request_id": "req-1",
    },
    events: [{ name: "exception", attributes: { "exception.message": "échec pour awa@example.test" } }],
    status: { code: 2, message: "Bearer abcdefghijkl" },
  };
  telemetry.scrubSpan(span);
  assert.deepEqual(Object.keys(span.attributes).sort(), ["http.method", "http.route", "http.status_code", "net.peer.name", "paynoval.request_id"]);
  assert.doesNotMatch(JSON.stringify(span), /JETON|awa@|abcdefghijkl|2250700/);
});

test("une requête Mongo perd ses valeurs et l'adresse de la base", () => {
  const span = { attributes: { "db.system": "mongodb", "db.operation": "find", "db.mongodb.collection": "users", "db.statement": '{"email":"awa@example.test"}', "net.peer.name": "cluster.mongodb.net", "db.connection_string": "mongodb://u:p@h" } };
  assert.deepEqual(telemetry.scrubSpan(span).attributes, { "db.system": "mongodb", "db.operation": "find", "db.mongodb.collection": "users" });
});

test("les métadonnées d'un journal sont masquées par clé et par valeur", () => {
  const out = JSON.stringify(telemetry.safeAttributes({ password: "hunter2", note: "awa@example.test", tel: "+2250700000001", nested: { otp: "123456" }, amount: 4000 }));
  assert.doesNotMatch(out, /hunter2|awa@|\+2250700000001|123456/);
  assert.match(out, /4000/);

  const loop = {};
  loop.self = loop;
  assert.deepEqual(telemetry.safeAttributes(loop), { telemetry_note: "métadonnées non sérialisables" });
});

test("le numéro de suivi part vers nos services, jamais vers un prestataire", () => {
  const hosts = telemetry.ownHosts({ PRINCIPAL_URL: "https://backend.test/api", TX_CORE_BASE_URL: "", SUMSUB_BASE_URL: "https://api.sumsub.com" });
  assert.deepEqual([...hosts], ["backend.test"]);

  const sent = [];
  const propagator = telemetry.createPropagator({
    inner: { inject: (context) => sent.push(context.host), extract: () => "reçu", fields: () => ["traceparent"] },
    getSpan: (context) => context.host && { attributes: { "net.peer.name": context.host } },
    hosts,
    acceptIncoming: false,
  });
  for (const host of ["backend.test", "api.sumsub.com", "monerails.test", undefined]) propagator.inject({ host }, {});
  assert.deepEqual(sent, ["backend.test"]);
  // À l'entrée publique, le numéro choisi par un client n'est pas cru.
  assert.equal(propagator.extract("contexte", {}), "contexte");
});

test("une ligne console part une fois, masquée, et s'affiche toujours", () => {
  const shown = [];
  const target = Object.fromEntries(["log", "info", "warn", "error"].map((m) => [m, (...args) => shown.push(args)]));
  const sent = [];
  telemetry.forwardConsole((level, body) => sent.push([level, body]), target);
  target.error("échec", { email: "awa@example.test" });
  assert.equal(shown.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "error");
  assert.doesNotMatch(sent[0][1], /awa@/);
});

test("une panne de l'outil se signale une fois, sans noyer les journaux", () => {
  const lines = [];
  const notify = telemetry.failureNotifier((line) => lines.push(line));
  for (let i = 0; i < 50; i += 1) notify(new Error("503"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /journaux restent/);
});

test("inactif : brancher un journal ou s'arrêter ne fait rien", async () => {
  telemetry.connectLogger({ add: () => assert.fail("ne doit rien ajouter") });
  await telemetry.shutdownTelemetry();
});

test("l'adresse du visiteur ne part pas ; heures, versions et montants restent", () => {
  const line = telemetry.safeText('::ffff:41.1.2.3 - - [25/Dec/2026:18:21:31 +0000] "GET /api/v1/auth/reset-password/JETON HTTP/1.1" 200 2001:db8::7 4000');
  assert.doesNotMatch(line, /41\.1\.2\.3|JETON|2001:db8/);
  assert.match(line, /25\/Dec\/2026:18:21:31/);
  assert.match(line, /HTTP\/1\.1" 200/);
  assert.match(line, /4000$/);
  assert.deepEqual(telemetry.safeAttributes({ ip: "41.1.2.3", version: "1.26.0", at: "18:21:31" }), { ip: "[ip]", version: "1.26.0", at: "18:21:31" });
});
