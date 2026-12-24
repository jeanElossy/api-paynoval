"use strict";

/** POINTS MINEURS DE L'AUDIT DE TX-CORE (2026-12-24) */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const src = (rel) => fs.readFileSync(path.join(__dirname, "..", "src", rel), "utf8");
const live = (rel) => src(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("T5 : un poids de risque publié par l'équipe s'applique aussi aux écarts d'habitude", () => {
  const { computeRiskScore, WEIGHTS, BASELINE_SIGNALS } = require("../src/services/risk/riskScore");
  const code = Object.values(BASELINE_SIGNALS || {}).find((c) => Number.isFinite(WEIGHTS[c]));
  assert.ok(code, "aucun signal d'habitude pesé");
  assert.doesNotMatch(live("services/risk/riskScore.js"), /WEIGHTS\[signal\.code\]/);
  assert.equal(typeof computeRiskScore, "function");
});

test("N3 : « sumsub » sans ses clés n'est pas annoncé actif", () => {
  const { assertScreeningReady } = require("../src/utils/screeningGuard");
  const lines = [];
  const logger = Object.fromEntries(["info", "warn", "error"].map((l) => [l, (m) => lines.push([l, m])]));
  const env = { SANCTIONS_SCREENING_ENABLED: "true", SANCTIONS_SCREENING_PROVIDER: "sumsub", SANCTIONS_SCREENING_FAIL_CLOSED: "true" };

  assertScreeningReady(env, logger);
  assert.equal(lines[0][0], "error");
  assert.match(lines[0][1], /REFUSÉE/);

  lines.length = 0;
  assertScreeningReady({ ...env, SUMSUB_APP_TOKEN: "a", SUMSUB_SECRET_KEY: "b" }, logger);
  assert.equal(lines[0][0], "info");
});

test("N4 : un dépôt est déclaré ENTRANT à Sumsub", async () => {
  const { screenWithSumsubTransactionMonitoring } = require("../src/services/risk/sumsubTransactionScreening");
  const directionOf = async (body) => {
    let sent;
    await screenWithSumsubTransactionMonitoring({
      queries: { recipient: { properties: { name: ["Awa Kone"], country: ["CI"] } } },
      input: { user: { _id: "u1" }, amount: 100, currencyCode: "XOF", body },
      applicantId: "app1",
      request: async ({ body: payload }) => {
        sent = payload;
        return {};
      },
    });
    return sent.data.info.direction;
  };
  assert.equal(await directionOf({ funds: "mobilemoney", destination: "paynoval" }), "in");
  assert.equal(await directionOf({ funds: "paynoval", destination: "mobilemoney" }), "out");
});

test("N2 : le dossier d'identité du destinataire ne se lit pas dans la requête", () => {
  assert.doesNotMatch(live("services/risk/sanctionsScreening.js"), /recipientInfo\.(sumsubApplicantId|applicantId)|body\.re\w+SumsubApplicantId/);
});

test("S3 : la limite des rappels ne lit pas X-Forwarded-For", () => {
  assert.doesNotMatch(live("routes/providerWebhookRoutes.js"), /x-forwarded-for/i);
});

test("S4 : les notifications sortent par pages", async () => {
  const file = require.resolve("../src/models/Notification");
  let asked;
  const query = { sort: () => query, limit: (n) => ((asked = n), query), lean: async () => Array.from({ length: asked }, (_, i) => ({ i })) };
  require.cache[file] = { id: file, filename: file, loaded: true, exports: () => ({ find: () => query }) };
  require("../src/config/db").getUsersConn = () => ({});
  const layer = require("../src/routes/notificationRoutes").stack.find((l) => l.route.path === "/" && l.route.methods.get);
  const handler = layer.route.stack.at(-1).handle;

  let body;
  await handler({ query: { limit: "9999" }, user: { id: "u1" } }, { json: (b) => (body = b) }, assert.ifError);
  assert.equal(body.data.length, 100);
  assert.equal(body.hasMore, true);
});

test("S2 : la description de l'API porte les mêmes gardes que /docs", () => {
  const code = live("server.js");
  assert.match(code, /app\.get\("\/openapi\.yaml", docsGuards/);
  assert.match(code, /app\.get\("\/openapi\.json", docsGuards/);
});

test("S5 : l'arrêt a un délai maximum", () => {
  const code = live("server.js");
  const stop = code.slice(code.indexOf("const graceful ="));
  assert.match(stop, /setTimeout\([\s\S]{0,300}process\.exit\(1\)[\s\S]{0,40}\.unref\(\)/);
});

test("S6 : aucun limiteur de route ne compte dans la seule mémoire du processus", () => {
  const dir = path.join(__dirname, "..", "src", "routes");
  for (const file of fs.readdirSync(dir)) {
    assert.doesNotMatch(live(`routes/${file}`), /(^|[^d])[rR]ateLimit\(\{/m, file);
  }
  const prefixes = fs.readdirSync(dir).flatMap((f) => [...live(`routes/${f}`).matchAll(/prefix: "([^"]+)"/g)].map((m) => m[1]));
  assert.equal(new Set(prefixes).size, prefixes.length, "deux limiteurs partageraient le même compteur");
});

test("H3 : aucune clé de jeton écrite dans le code", () => {
  assert.doesNotMatch(live("middleware/authMiddleware.js"), /dev-secret/);
});

test("D1 : la personne connectée signe, pas celle que cite la requête", () => {
  const code = live("controllers/adminCancelRefund.controller.js");
  assert.match(code, /req\.user \|\| req\.admin[\s\S]{0,60}signedIn \|\| req\.body\?\.requestedBy/);
});

test("G1 : l'import de transactions est retiré", () => {
  const res = { status: (c) => ((res.code = c), res), json: (b) => (res.body = b) };
  require("../src/controllers/internalTransactions.controller").importTransaction({ body: { status: "???" } }, res);
  assert.equal(res.code, 410);
});

test("V6 : aucun arrondi à deux décimales sur les frais d'annulation", () => {
  const code = live("services/transactions/handlers/cancelTransaction.js");
  assert.match(code, /roundMoney\(fee\.cancellationFee, sourceCurrency\)/);
  assert.match(code, /roundMoney\(grossSource - cancellationFee, sourceCurrency\)/);
});

test("habitude du client : la requête compare un identifiant, pas un texte", async () => {
  const { createBaselineStore } = require("../src/services/risk/baselineStore");
  let pipeline;
  const store = createBaselineStore({
    resolveModel: () => ({
      aggregate: (p) => {
        pipeline = p;
        const cursor = { option: () => cursor, allowDiskUse: () => cursor, then: (ok) => ok([]) };
        return cursor;
      },
    }),
    buildAmountExpr: () => "$amount",
  });
  const read = Object.values(store).find((f) => typeof f === "function");
  await read({ userId: "64b000000000000000000002", currency: "CAD", currencyIso: "CAD" });
  const match = JSON.parse(JSON.stringify(pipeline[0].$match, (k, v) => (k === "sender" ? v.constructor.name : v)));
  assert.match(JSON.stringify(pipeline[0].$match), /64b000000000000000000002/);
  const sender = pipeline[0].$match.sender || pipeline[0].$match.$and[0].sender;
  assert.notEqual(typeof sender, "string", JSON.stringify(match));
});

test("une seule réponse à « ce jeton de service est-il valide ? », et `INTERNAL_TOKEN` suffit", () => {
  const { NOMS_JETON_INTERNE } = require("../src/utils/internalTokens");
  const { verifyInternalToken } = require("../src/middleware/verifyInternalToken");
  const saved = Object.fromEntries(NOMS_JETON_INTERNE.map((n) => [n, process.env[n]]));
  for (const n of NOMS_JETON_INTERNE) delete process.env[n];

  const ask = (headers) => {
    let code = 0;
    const res = { status: (c) => ((code = c), res), json: () => res };
    verifyInternalToken({ headers }, res, () => (code = 200));
    return code;
  };

  try {
    assert.equal(ask({ "x-internal-token": "" }), 500, "rien de configuré : rien ne passe");
    process.env.INTERNAL_TOKEN = "jeton-de-service-de-test";
    assert.equal(ask({ "x-internal-token": "jeton-de-service-de-test" }), 200);
    assert.equal(ask({ "x-internal-token": "jeton-de-service-de-tesx" }), 401);
    assert.equal(ask({}), 401);
  } finally {
    for (const [n, v] of Object.entries(saved)) v === undefined ? delete process.env[n] : (process.env[n] = v);
  }

  for (const file of fs.readdirSync(path.join(__dirname, "..", "src", "routes"))) {
    assert.doesNotMatch(live(`routes/${file}`), /process\.env\.TX_CORE_INTERNAL_TOKEN/, `${file} a sa propre liste`);
  }
});

test("la limite par session compte les clients relayés par la passerelle", () => {
  const code = live("routes/transactionsRoutes.js");
  const limiter = code.slice(code.indexOf("const sessionSensitiveLimiter"));
  assert.match(limiter, /skip: \(req\) => !hasUserSession\(req\) && isValidInternalToken\(req\)/);
});

test("la réponse d'initiation ne décrit ni trésorerie ni corridor interne", () => {
  for (const file of ["initiateInternal", "initiateExternalTransactions"]) {
    const code = live(`services/transactions/handlers/${file}.js`);
    for (const body of code.split("return res.status(201).json({").slice(1)) {
      assert.doesNotMatch(body.slice(0, body.indexOf("\n    });")), /treasury|corridorLock/i, file);
    }
  }
});
