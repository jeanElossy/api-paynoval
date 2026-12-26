"use strict";

/**
 * Rapport de démarrage en mode Monerails (`providerConfigReport`) — règle B.6 :
 * un service qui ne peut pas payer le dit, avec sa conséquence, et un rail
 * ACTIVÉ mais non prêt bloque le démarrage. Jamais de clé ni de secret au journal.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  describeProviderRails,
  formatProviderRailsReport,
  assertProviderRails,
} = require("../../src/providers/providerConfigReport");

const STAGING_READY = {
  APP_ENV: "staging",
  PROVIDER_RAILS_ENABLED: "orange,wave",
  MONERAILS_API_KEY: "mr_test_SECRETKEY0001",
  MONERAILS_WEBHOOK_SECRET: "whsec_TOPSECRET",
};

test("Monerails prêt : les opérateurs activés sont RÉELS, sans aucune variable <OPÉRATEUR>_*", () => {
  const report = describeProviderRails(STAGING_READY);
  assert.deepEqual(report.live.map((r) => r.provider).sort(), ["moov", "mtn", "orange", "wave"]);
  assert.equal(report.ok, true);
  assert.doesNotThrow(() => assertProviderRails(STAGING_READY));
});

test("clé de TEST en production : opérateurs activés en défaut ⇒ démarrage REFUSÉ", () => {
  const env = { ...STAGING_READY, APP_ENV: "production" };
  assert.throws(() => assertProviderRails(env), (err) => {
    assert.equal(err.code, "PROVIDER_CONFIG_INVALID");
    assert.ok(err.message.includes("MONERAILS_TEST_KEY_IN_PRODUCTION"));
    assert.equal(err.message.includes("SECRETKEY"), false);
    return true;
  });
});

test("sans secret des rappels : en défaut, et la conséquence est dite", () => {
  const env = { ...STAGING_READY };
  delete env.MONERAILS_WEBHOOK_SECRET;

  const report = describeProviderRails(env);
  assert.equal(report.ok, false);
  assert.equal(report.broken[0].code, "MONERAILS_WEBHOOKS_NOT_READY");

  const text = formatProviderRailsReport(report).join("\n");
  assert.match(text, /⚠️ {2}mobile money exécuté par Monerails/);
  assert.match(text, /tout rappel sera refusé en 401/);
});

test("le journal nomme l'exécutant et son état, jamais la clé ni le secret", () => {
  const text = formatProviderRailsReport(describeProviderRails(STAGING_READY)).join("\n");
  assert.match(text, /mobile money exécuté par Monerails \(APP_ENV=staging\)/);
  assert.match(text, /clé test/);
  assert.equal(text.includes("SECRETKEY"), false);
  assert.equal(text.includes("TOPSECRET"), false);
});

test("sans clé : les opérateurs activés sont en défaut avec UNE cause, démarrage refusé", () => {
  const env = { ...STAGING_READY };
  delete env.MONERAILS_API_KEY;

  const report = describeProviderRails(env);
  assert.equal(report.ok, false);
  assert.equal(report.broken.length, 2, "orange et wave, activés");

  const text = formatProviderRailsReport(report).join("\n");
  assert.equal(text.match(/❌/g).length, 1, "une cause commune se dit une fois");
  assert.match(text, /orange, wave\[mobilemoney\]/);
  assert.throws(() => assertProviderRails(env), { code: "PROVIDER_CONFIG_INVALID" });
});

test("le démarrage dit que des numéros de test partent, et lesquels ; rien avec une clé réelle", () => {
  const say = (env) => formatProviderRailsReport(describeProviderRails(env)).join("\n");
  assert.match(say(STAGING_READY), /numéros de TEST envoyés à la place des vrais \(CI, ML, NE, SN, BJ, TG, BF, GW\), résultat joué : réussi/);
  assert.match(say({ ...STAGING_READY, MONERAILS_TEST_PHONE_RESULT: "failure" }), /résultat joué : ÉCHEC/);
  const live = { ...STAGING_READY, APP_ENV: "production", MONERAILS_API_KEY: "mr_live_SECRETKEY0001", MONERAILS_TEST_PHONE_RESULT: "failure" };
  assert.doesNotMatch(say(live), /numéros de TEST/);
});

test("la carte n'est PAS jugée sur Monerails", () => {
  const report = describeProviderRails({ ...STAGING_READY, PROVIDER_RAILS_ENABLED: "visa_direct" });
  const card = report.rails.find((r) => r.rail === "card");
  assert.notEqual(card.reason, "via monerails");
});

test("le démarrage dit quelles pages d'opérateur peuvent s'ouvrir", () => {
  const say = (env) => formatProviderRailsReport(describeProviderRails(env)).join("\n");
  assert.match(say(STAGING_READY), /pages d'opérateur autorisées : pay\.wave\.com \(/);
  assert.match(say({ ...STAGING_READY, MONERAILS_REDIRECT_HOSTS: "pay.example.test" }), /autorisées : pay\.wave\.com, pay\.example\.test \(/);
  assert.match(say({ ...STAGING_READY, APP_ENV: "production", MONERAILS_API_KEY: "mr_live_SECRETKEY0001" }), /l'adresse https rendue par Monerails est suivie/);
});
