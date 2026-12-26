"use strict";

/**
 * Client HTTP et configuration Monerails (`src/providers/monerails/monerailsClient.js`).
 * Aucun réseau : un faux `http` enregistre les requêtes et rend des réponses.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createMonerailsClient,
  resolveMonerailsConfig,
  requireApiConfig,
  describeMonerails,
  MonerailsModeMismatchError,
} = require("../../src/providers/monerails/monerailsClient");
const { OUTCOMES, MONERAILS_BASE_URL } = require("../../src/providers/monerails/monerailsRules");

const KEY = "mr_test_SECRETKEY0001";

function fakeHttp(respond) {
  const calls = [];
  return {
    calls,
    async request(config) {
      calls.push(config);
      return respond(config, calls.length);
    },
  };
}

function client(http, expectedLivemode = false) {
  return createMonerailsClient({ apiKey: KEY, expectedLivemode, timeoutMs: 5000, http });
}

test("requête : hôte fixe, clé en Bearer, clé d'idempotence, aucune redirection", async () => {
  const http = fakeHttp(() => ({
    status: 201,
    data: { id: "col_1", object: "collection", livemode: false, status: "pending" },
    headers: {},
  }));

  const res = await client(http).createCollection({ amount: 100 }, "paynoval:collection:PNV-1");

  assert.equal(res.outcome, OUTCOMES.OK);
  const call = http.calls[0];
  assert.equal(call.url, `${MONERAILS_BASE_URL}/collections`);
  assert.equal(call.method, "POST");
  assert.equal(call.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(call.headers["Idempotency-Key"], "paynoval:collection:PNV-1");
  assert.equal(call.maxRedirects, 0);
  assert.equal(call.timeout, 5000);
});

test("aucune réponse : INCERTAIN, et l'erreur ne cite pas la clé", async () => {
  const http = fakeHttp(() => {
    const err = new Error(`timeout of 5000ms exceeded — Authorization: Bearer ${KEY}`);
    err.code = "ECONNABORTED";
    throw err;
  });

  const res = await client(http).createPayout({ amount: 1 }, "k");

  assert.equal(res.outcome, OUTCOMES.UNCERTAIN);
  assert.deepEqual(res.error, { code: "TIMEOUT" });
  assert.equal(JSON.stringify(res).includes("SECRETKEY"), false);
});

test("5xx : incertain ; 402 balance_insufficient : attente de liquidité ; 400 : refus", async () => {
  const replies = [
    { status: 502, data: "<html>bad gateway</html>" },
    { status: 402, data: { error: { type: "request_failed", code: "balance_insufficient", request_id: "req_9" } } },
    { status: 400, data: { error: { type: "invalid_request_error", code: "parameter_invalid", param: "phone", request_id: "req_8" } } },
  ];
  const http = fakeHttp((_c, n) => ({ ...replies[n - 1], headers: {} }));
  const c = client(http);

  assert.equal((await c.createPayout({}, "k")).outcome, OUTCOMES.UNCERTAIN);

  const liquidity = await c.createPayout({}, "k");
  assert.equal(liquidity.outcome, OUTCOMES.INSUFFICIENT_LIQUIDITY);
  assert.equal(liquidity.error.requestId, "req_9");

  const refused = await c.createPayout({}, "k");
  assert.equal(refused.outcome, OUTCOMES.REFUSED);
  assert.equal(refused.error.code, "parameter_invalid");
  assert.equal(refused.error.param, "phone");
});

test("monde : un objet de test reçu en production LÈVE ; livemode absent aussi", async () => {
  const http = fakeHttp(() => ({ status: 200, data: { id: "po_1", livemode: false }, headers: {} }));
  await assert.rejects(() => client(http, true).retrievePayout("po_1"), MonerailsModeMismatchError);

  const noFlag = fakeHttp(() => ({ status: 200, data: { id: "po_1" }, headers: {} }));
  await assert.rejects(() => client(noFlag, false).retrievePayout("po_1"), MonerailsModeMismatchError);

  const list = fakeHttp(() => ({
    status: 200,
    data: { object: "list", data: [{ id: "a", livemode: false }, { id: "b", livemode: true }] },
    headers: {},
  }));
  await assert.rejects(() => client(list, false).listPayoutsByReference("PNV-1"), MonerailsModeMismatchError);
});

test("rejeu signalé par Monerails (Idempotent-Replayed) remonte", async () => {
  const http = fakeHttp(() => ({
    status: 201,
    data: { id: "po_1", livemode: false },
    headers: { "idempotent-replayed": "true" },
  }));
  assert.equal((await client(http).createPayout({}, "k")).replayed, true);
});

test("identifiant dans un chemin : jeu de caractères restreint", async () => {
  const http = fakeHttp(() => ({ status: 200, data: { livemode: false }, headers: {} }));
  assert.throws(() => client(http).retrievePayout("../balance"), { code: "MONERAILS_ID_INVALID" });
  assert.equal(http.calls.length, 0);
});

test("configuration : clé de test en production ⇒ 503 nommé, jamais la clé", () => {
  const env = { APP_ENV: "production", MONERAILS_API_KEY: KEY };
  assert.throws(() => requireApiConfig(env), (err) => {
    assert.equal(err.status, 503);
    assert.equal(err.code, "MONERAILS_TEST_KEY_IN_PRODUCTION");
    assert.equal(err.message.includes("SECRETKEY"), false);
    return true;
  });

  const ok = requireApiConfig({ APP_ENV: "staging", MONERAILS_API_KEY: KEY });
  assert.equal(ok.expectedLivemode, false);
});

test("configuration : le journal de démarrage ne cite ni la clé ni le secret", () => {
  const env = {
    APP_ENV: "staging",
    MONERAILS_API_KEY: KEY,
    MONERAILS_WEBHOOK_SECRET: "whsec_TOPSECRET",
  };
  const text = JSON.stringify(describeMonerails(env));
  assert.equal(text.includes("SECRETKEY"), false);
  assert.equal(text.includes("TOPSECRET"), false);
  assert.equal(describeMonerails(env).apiReady, true);
  assert.equal(describeMonerails(env).webhooksReady, true);
  assert.equal(describeMonerails({ APP_ENV: "staging" }).webhooksReady, false);
});

test("configuration : bornes du délai et de la tolérance, hôtes de redirection en minuscules", () => {
  const cfg = resolveMonerailsConfig({
    MONERAILS_TIMEOUT_MS: "999999",
    MONERAILS_WEBHOOK_TOLERANCE_SEC: "5",
    MONERAILS_REDIRECT_HOSTS: " Pay.Wave.com , Pay.Example.test , ",
    MONERAILS_WEBHOOK_SECRET: "whsec_a",
    MONERAILS_WEBHOOK_SECRET_PREVIOUS: "whsec_b",
  });
  assert.equal(cfg.timeoutMs, 60000);
  assert.equal(cfg.toleranceSec, 30);
  assert.deepEqual(cfg.redirectHosts, ["pay.wave.com", "pay.example.test"]);
  assert.deepEqual(resolveMonerailsConfig({}).redirectHosts, ["pay.wave.com"], "un oubli de la variable ne ferme plus Wave");
  assert.equal(resolveMonerailsConfig({ APP_ENV: "staging" }).trustReceivedPage, false, "test : liste seulement");
  assert.equal(resolveMonerailsConfig({ APP_ENV: "production" }).trustReceivedPage, true, "production : adresse reçue");
  assert.deepEqual(cfg.webhookSecrets, ["whsec_a", "whsec_b"]);
});
