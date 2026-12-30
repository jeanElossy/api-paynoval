"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const src = (file) => fs.readFileSync(path.join(__dirname, "..", "src", file), "utf8");

test("chaque route de risque exige le jeton interne", () => {
  const routes = src("routes/internalAdminTransactions.routes.js");
  const lines = routes.split("\n").filter((l) => l.includes("riskAdmin."));
  assert.equal(lines.length, 13);
  for (const line of lines) assert.match(line, /verifyInternalToken, riskAdmin\./);
});

test("aucune route interne ne s'ouvre sans le jeton", () => {
  const calls = src("routes/internalAdminTransactions.routes.js").split(/\nrouter\.(?:get|post|put|patch|delete)\(/).slice(1);
  assert.ok(calls.length > 30);
  // `staffOnly` commence lui-même par le jeton, puis revérifie la personne.
  assert.match(src("middleware/internalCaller.js"), /return \[internalProtect, refuseBlockedStaff, requireRole/);
  for (const call of calls) assert.match(call.split(");")[0], /verifyInternalToken|staffOnly\(/, call.slice(0, 80));
});

test("une réconciliation illisible répond 503, jamais une liste vide", () => {
  assert.match(src("controllers/internalAdminRisk.controller.js"), /status\(503\)[\s\S]*RECONCILIATION_UNAVAILABLE/);
});

test("une entrée de blocage ne se supprime pas", () => {
  assert.doesNotMatch(src("controllers/internalAdminRisk.controller.js"), /deleteOne|findByIdAndDelete/);
});

test("la fiche transaction porte ses écritures, sans masquer une panne", () => {
  const controller = src("controllers/internalAdminTransactions.controller.js");
  assert.match(controller, /tx\.ledgerEntries = await readLedgerEntries\(tx\._id\)/);
  assert.match(controller, /`null` means unreadable/);
});
