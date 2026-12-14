"use strict";

/**
 * Aiguillage du mobile money réel vers Monerails, et place de Monerails dans le
 * chemin unique de l'argent.
 *
 *   - réel : tout opérateur connu ⇒ adaptateur Monerails (défaut) ;
 *   - simulation : toujours l'homologue de simulation de l'opérateur ;
 *   - `MOBILE_MONEY_PSP` inconnue ⇒ refus (503), jamais un repli ;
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

test("réel : chaque opérateur part chez Monerails par défaut", () => {
  // Noms canoniques : les alias (`orange_money`, `flooz`…) sont normalisés en
  // amont par `providerExecutorRegistry.normalizeProvider`.
  for (const operator of ["orange", "mtn", "moov", "wave", "ORANGE", " Wave "]) {
    assert.equal(selector.routeLiveMobileMoney(operator, {}), monerailsAdapter, operator);
  }
  assert.equal(selector.routeLiveMobileMoney("monerails", {}), monerailsAdapter);
});

test("réel : MOBILE_MONEY_PSP=legacy rend l'adaptateur de l'opérateur", () => {
  const adapter = selector.routeLiveMobileMoney("wave", { MOBILE_MONEY_PSP: "legacy" });
  assert.equal(adapter.provider, "wave");
});

test("réel : valeur inconnue ⇒ 503 nommé, jamais un repli", () => {
  assert.throws(() => selector.routeLiveMobileMoney("wave", { MOBILE_MONEY_PSP: "monerail" }), {
    code: "MOBILE_MONEY_PSP_INVALID",
    status: 503,
  });
});

test("réel : un opérateur inconnu est refusé, même routé chez Monerails", () => {
  assert.throws(() => selector.routeLiveMobileMoney("djamo", {}), /Unsupported mobile money provider/);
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

test("versement : `adapter.payout(` n'est appelé que par les deux exécuteurs et le remboursement invité", () => {
  // Les exécuteurs ne sont atteints que par `submitExternalExecution`, qui refuse
  // un transfert non réclamé ; le remboursement invité est réservé à l'admin.
  // Un NOUVEL appelant doit être ajouté ici en connaissance de cause.
  assert.deepEqual(filesCalling(/\badapter\.payout\s*\(/), [
    "services/cagnotte/guestRefund.js",
    "services/transactions/providers/cardExecutor.js",
    "services/transactions/providers/mobilemoneyExecutor.js",
  ]);
});

test("transfert vers un tiers : aucun versement tant que le destinataire n'a pas réclamé", () => {
  const src = fs.readFileSync(
    path.join(SRC, "services/transactions/handlers/submitExternalExecution.js"),
    "utf8"
  );
  const guard = src.indexOf('if (tx.providerStatus === "AWAITING_RECIPIENT_CLAIM")');
  const execute = src.indexOf("await resolved.execute(");
  assert.ok(guard > 0 && execute > guard, "le verrou de réclamation doit précéder l'appel prestataire");
});
