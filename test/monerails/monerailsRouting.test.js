"use strict";

/**
 * Aiguillage du mobile money réel vers Monerails, et place de Monerails dans le
 * chemin unique de l'argent.
 *
 *   - réel : tout opérateur servi ⇒ adaptateur Monerails, le seul exécutant ;
 *   - simulation : l'homologue de simulation de Monerails, au même nom ;
 *   - opérateur inconnu ⇒ refus, jamais un repli ;
 *   - le rappel « authentique sans règlement » n'est acquitté qu'APRÈS la
 *     vérification de signature et AVANT le registre ;
 *   - le versement Monerails n'est appelé que par les exécuteurs, eux-mêmes
 *     atteints par `submitExternalExecution`, qui refuse tout transfert non
 *     réclamé (code SMS ET question de sécurité du destinataire).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const selector = require("../../src/providers/providerSelector");
const monerailsAdapter = require("../../src/providers/mobilemoney/monerailsAdapter");

const SRC = path.join(__dirname, "../../src");

test("chaque opérateur servi est exécuté par Monerails — et lui seul", () => {
  // Noms canoniques : les alias (`orange_money`, `flooz`…) sont normalisés en
  // amont par `providerExecutorRegistry.normalizeProvider`.
  for (const operator of ["orange", "mtn", "moov", "wave", "ORANGE", " Wave ", "monerails"]) {
    assert.equal(selector.getMobileMoneyAdapter(operator), monerailsAdapter, operator);
  }
  // Catalogue unique : zone XOF ouverte le 2026-12-15.
  assert.deepEqual(
    [...selector.MOBILE_MONEY_OPERATORS].sort(),
    Object.keys(require("../../src/providers/monerails/monerailsRules").MOBILE_MONEY_OPERATOR_CATALOG).sort()
  );
  for (const operator of ["free", "tmoney", "celtiis", "airtel", "djamo"]) {
    assert.equal(selector.getMobileMoneyAdapter(operator), monerailsAdapter, operator);
  }
});

test("un opérateur inconnu est REFUSÉ, jamais confié à Monerails « au cas où »", () => {
  for (const operator of ["mpesa", "", "vodafone", "airtel_tigo_inconnu"]) {
    assert.throws(() => selector.getMobileMoneyAdapter(operator), /Unsupported mobile money provider/, operator);
  }
});

test("plus aucun adaptateur par opérateur ni bascule de secours (2026-12-14)", () => {
  for (const gone of [
    "providers/mobilemoney/waveAdapter.js",
    "providers/mobilemoney/orangeAdapter.js",
    "providers/mobilemoney/mtnAdapter.js",
    "providers/mobilemoney/moovAdapter.js",
    "providers/mobilemoney/accountNameLookup.js",
    "providers/mobileMoneyPsp.js",
  ]) {
    assert.equal(fs.existsSync(path.join(SRC, gone)), false, `${gone} ne doit pas revenir`);
  }
  assert.deepEqual(fs.readdirSync(path.join(SRC, "providers/mobilemoney")).sort(), ["monerailsAdapter.js"]);
});

test("getProviderAdapter : live ⇒ Monerails ; simulation ⇒ son homologue de simulation, au même nom", () => {
  const live = selector.getProviderAdapter({
    rail: "mobilemoney",
    provider: "orange",
    mode: "live",
    appEnv: "staging",
  });
  assert.equal(live.provider, "monerails");

  const sandbox = selector.getProviderAdapter({
    rail: "mobilemoney",
    provider: "orange",
    mode: "sandbox",
    appEnv: "staging",
  });
  assert.equal(sandbox.sandbox, true);
  // Même nom que le réel : l'historique de simulation ressemble au réel.
  assert.equal(sandbox.provider, "monerails");
});

test("rappels : « ignoré » APRÈS la signature, AVANT le registre et le règlement", () => {
  const src = fs.readFileSync(path.join(SRC, "controllers/providerWebhookController.js"), "utf8");
  const body = src.slice(src.indexOf("async function providerWebhookController"));

  const verified = body.indexOf("if (parsed.verified !== true)");
  const ignored = body.indexOf("if (parsed.ignored === true)");
  const claim = body.indexOf("await claimEvent(");
  const settle = body.indexOf("await settleExternalTransaction(");

  assert.ok(verified > 0 && ignored > 0 && claim > 0 && settle > 0);
  assert.ok(verified < ignored, "l'acquittement doit suivre la vérification de signature");
  assert.ok(ignored < claim, "un événement acquitté n'entre jamais au registre");
  assert.ok(claim < settle);
});

function filesCalling(pattern) {
  const callers = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js") && pattern.test(fs.readFileSync(full, "utf8"))) {
        callers.push(path.relative(SRC, full));
      }
    }
  };
  walk(SRC);
  return callers.sort();
}

test("versement Monerails : l'ordre réseau n'est émis que par l'adaptateur", () => {
  assert.deepEqual(filesCalling(/\.createPayout\s*\(/), ["providers/mobilemoney/monerailsAdapter.js"]);
});

test("versement : un ordre ne part que des exécuteurs et du remboursement invité", () => {
  // Les exécuteurs ne sont atteints que par `submitExternalExecution`, qui refuse
  // un transfert non réclamé ; le remboursement invité est réservé à l'admin.
  // Un NOUVEL appelant doit être ajouté ici en connaissance de cause.
  // Les exécuteurs passent par `sendToProvider` (issue incertaine ≠ refus).
  assert.deepEqual(filesCalling(/\badapter\.payout\s*\(|\bsendToProvider\(adapter, "payout"/), [
    "services/cagnotte/guestRefund.js",
    "services/transactions/providers/cardExecutor.js",
    // Interac (2026-12-16) : RETRAIT vers ses propres coordonnées vérifiées, jamais un tiers.
    "services/transactions/providers/interacExecutor.js",
    "services/transactions/providers/mobilemoneyExecutor.js",
  ]);
});

test("transfert vers un tiers : aucun versement tant que le destinataire n'a pas réclamé", () => {
  const src = fs.readFileSync(
    path.join(SRC, "services/transactions/handlers/submitExternalExecution.js"),
    "utf8"
  );
  const guard = src.indexOf('if (current.providerStatus === "AWAITING_RECIPIENT_CLAIM")');
  const execute = src.indexOf("await callProvider(");
  assert.ok(guard > 0 && execute > guard, "le verrou de réclamation doit précéder l'appel prestataire");
});

test("simulation : relecture « indisponible » (aucune décision), code du payeur contrôlé comme en réel", async () => {
  const sandbox = selector.getProviderAdapter({
    rail: "mobilemoney",
    provider: "wave",
    mode: "sandbox",
    appEnv: "staging",
  });

  // Jamais un faux « introuvable » : la reprise n'en tire aucune décision.
  assert.deepEqual(await sandbox.retrieve({ kind: "payout", reference: "PNV-1" }), {
    outcome: "uncertain",
    code: "SANDBOX_NO_RETRIEVAL",
  });

  await assert.rejects(() => sandbox.authorizeCollection({ providerReference: "x", otp: "12" }), {
    code: "OTP_INVALID",
  });
  assert.equal((await sandbox.authorizeCollection({ providerReference: "x", otp: "123456" })).outcome, "ok");

  // L'interface réelle n'expose ni la fabrique ni les outils de test.
  assert.deepEqual(
    Object.keys(monerailsAdapter).filter((k) => /createMonerailsAdapter|SETTLEMENT_EVENTS|pickObjectFields/.test(k)),
    []
  );
});
