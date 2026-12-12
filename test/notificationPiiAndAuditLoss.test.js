"use strict";

/**
 * Notifications sans adresse e-mail, journal d'audit jamais avalé
 * (2026-12-12, règles B.4 et B.1, invariant A.4).
 *
 * Constaté : `senderEmail` / `receiverEmail` partaient sur le bus et dans les
 * données de la push des transferts, et le nom affiché retombait sur
 * l'adresse e-mail du correspondant. Trois annulations (manuelle, par le
 * client, automatique) avalaient l'échec du journal d'audit
 * (`.catch(() => {})`). Ce test échoue si l'un des deux revient.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (rel) =>
  fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("notifications de transaction : aucune adresse e-mail chargée, transportée ni affichée", () => {
  const src = read("src/services/transactions/transactionNotificationService.js");
  assert.doesNotMatch(src, /senderEmail|receiverEmail/);
  assert.doesNotMatch(src, /\.email \|\|/);
  assert.doesNotMatch(src, /select\("_id email /);
});

test("annulations : l'échec du journal d'audit est signalé (AUDIT_LOG_LOST), jamais avalé", () => {
  for (const rel of [
    "src/services/cancellation.service.js",
    "src/services/transactions/handlers/cancelTransaction.js",
    "src/services/transactionAutoCancelService.js",
  ]) {
    const src = read(rel);
    assert.match(src, /logTransaction\([\s\S]*?\)\.catch\(\s*auditLogLost\(/, rel);
    assert.doesNotMatch(src, /logTransaction\([^;]*?\)\.catch\(\(\) => \{\}\)/, rel);
  }
});

test("le signalement porte le marqueur et la conséquence, sans donnée personnelle", () => {
  const logged = [];
  const loggerPath = require.resolve("../src/logger");
  const real = require(loggerPath);
  const original = real.error;
  real.error = (msg, meta) => logged.push({ msg, meta });
  try {
    delete require.cache[require.resolve("../src/services/transactions/shared/auditLogLost")];
    const { auditLogLost } = require("../src/services/transactions/shared/auditLogLost");
    auditLogLost({ scope: "cancellation", tx: { _id: "t1", reference: "PNV-1", recipientEmail: "x@y.z" } })(new Error("db down"));
  } finally {
    real.error = original;
  }
  assert.equal(logged.length, 1);
  assert.equal(logged[0].meta.marqueur, "AUDIT_LOG_LOST");
  assert.equal(logged[0].meta.transactionId, "t1");
  assert.doesNotMatch(JSON.stringify(logged[0]), /x@y\.z/);
});
