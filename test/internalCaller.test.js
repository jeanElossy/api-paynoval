"use strict";

/**
 * Le jeton de la passerelle ne suffit pas : Tx-Core revérifie QUI est derrière
 * (test d'intrusion, 2026-12-25). Vrais routeurs, vraie garde, vraies requêtes
 * HTTP ; seuls le compte lu en base et le dernier gestionnaire sont simulés.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const SRC = path.join(__dirname, "..", "src");
for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8").split("\n")) {
  const key = line.split("=")[0].trim();
  if (key && !key.startsWith("#") && !process.env[key]) process.env[key] = "test";
}
process.env.LOG_LEVEL = "silent";
const TOKEN = "GW_token_de_test_suffisamment_long_0123456789";
process.env.GATEWAY_INTERNAL_TOKEN = TOKEN;

const ID = "64ab64ab64ab64ab64ab64ab";
let account = null;
function stub(rel, exports) {
  const id = require.resolve(path.join(SRC, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub("config/db.js", { getUsersConn: () => ({}), getTxConn: () => null });
stub("models/User.js", () => ({ findById: () => ({ select: () => ({ lean: async () => account }) }) }));

const express = require("express");

const STAFF_ROUTERS = ["feesRoutes", "fxRulesRoutes", "pricingRulesRoutes", "pricingChangeRequestsRoutes", "exchangeRatesRoutes", "limitPoliciesRoutes"];
const SERVICE_ROUTERS = ["internalWallets.routes", "internalTransactions.routes", "internalSandboxRoutes"];
/** Lues aussi par un client, donc hors de la garde d'équipe. */
const FOR_CUSTOMERS = ["feesRoutes GET /simulate", "exchangeRatesRoutes GET /rate"];

function loadRoutes(names) {
  const app = express();
  const routes = [];
  for (const name of names) {
    const router = require(path.join(SRC, "routes", name));
    for (const { route } of router.stack.filter((layer) => layer.route)) {
      route.stack.at(-1).handle = (_req, res) => res.status(299).end();
      for (const method of Object.keys(route.methods)) {
        const label = `${name} ${method.toUpperCase()} ${route.path}`;
        routes.push({ label, method: method.toUpperCase(), url: `/${name}${route.path.replace(/:\w+/g, "1")}` });
      }
    }
    app.use(`/${name}`, router);
  }
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  return { app, routes };
}

const staff = loadRoutes(STAFF_ROUTERS);
const services = loadRoutes(SERVICE_ROUTERS);

async function statuses({ app, routes }, { user = null, token = TOKEN, session = null }) {
  account = user;
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const headers = { "x-internal-token": token, ...(user ? { "x-user-id": ID } : {}), ...(session ? { authorization: `Bearer ${session}` } : {}) };
  const out = {};
  for (const { label, method, url } of routes) {
    if (FOR_CUSTOMERS.includes(label)) continue;
    out[label] = (await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers })).status;
  }
  server.close();
  return out;
}

const only = (result) => [...new Set(Object.values(result))].sort();
const person = (more) => ({ _id: ID, role: "user", mode: "live", accountStatus: "active", ...more });
const admin = (more) => person({ role: "admin", twoFaEnabled: true, hiddenFromTransfers: true, ...more });

test("⚠️ barèmes, frais, taux, plafonds : le jeton de la passerelle n'ouvre rien à un client", async () => {
  assert.ok(staff.routes.length > 25, `routes chargées : ${staff.routes.length}`);
  assert.deepEqual(only(await statuses(staff, { user: person() })), [403]);
  assert.deepEqual(only(await statuses(staff, { user: person({ role: "support", twoFaEnabled: true }) })), [403]);
});

test("⚠️ ni à un appel sans personne derrière, ni à un mauvais jeton", async () => {
  assert.deepEqual(only(await statuses(staff, {})), [403]);
  assert.deepEqual(only(await statuses(staff, { user: admin(), token: "x" })), [401]);
});

test("⚠️ un membre de l'équipe désactivé ou bloqué est refusé", async () => {
  for (const state of [{ isBlocked: true }, { staffStatus: "suspended" }, { accountStatus: "frozen" }, { isLoginDisabled: true }]) {
    assert.deepEqual(only(await statuses(staff, { user: admin(state) })), [403], JSON.stringify(state));
  }
});

test("un administrateur actif passe partout (400 : corps vide refusé par le validateur)", async () => {
  const result = await statuses(staff, { user: admin() });
  for (const [label, status] of Object.entries(result)) {
    assert.ok(status === 299 || (status === 400 && label.startsWith("limitPoliciesRoutes POST")), `${label} → ${status}`);
  }
});

test("⚠️ portefeuilles, trésoreries, simulation : jamais au nom d'une personne, même un administrateur", async () => {
  assert.ok(services.routes.length >= 9, `routes chargées : ${services.routes.length}`);
  assert.deepEqual(only(await statuses(services, { user: person() })), [403]);
  assert.deepEqual(only(await statuses(services, { user: admin() })), [403]);
  // Session du client transmise telle quelle, sans `x-user-id`.
  assert.deepEqual(only(await statuses(services, { session: "aaa.bbb.ccc" })), [403]);
});

test("le backend, qui n'envoie pas d'utilisateur, continue de les appeler", async () => {
  assert.deepEqual(only(await statuses(services, {})), [299]);
});

test("⚠️ conformité et journal AML : la passerelle relaie, Tx-Core revérifie la personne", async () => {
  const { app, routes } = loadRoutes(["internalAdminTransactions.routes"]);
  const relayed = { app, routes: routes.filter(({ url }) => /compliance|aml/.test(url)) };
  assert.equal(relayed.routes.length, 2);

  assert.deepEqual(only(await statuses(relayed, { user: admin() })), [299]);
  assert.deepEqual(only(await statuses(relayed, { user: person() })), [403]);
  assert.deepEqual(only(await statuses(relayed, {})), [403]);

  // Un analyste lit la conformité, pas le journal AML complet.
  const analyst = await statuses(relayed, { user: admin({ role: "compliance" }) });
  assert.deepEqual(Object.values(analyst).sort(), [299, 403]);

  // Le reste (ajustements, décisions) garde le jeton du backend seul.
  const others = { app, routes: routes.filter(({ url }) => !/compliance|aml/.test(url)) };
  assert.deepEqual(only(await statuses(others, { user: admin() })), [401]);
});
