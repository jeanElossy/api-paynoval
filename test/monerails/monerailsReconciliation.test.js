"use strict";

/**
 * Rapprochement avec Monerails (2026-12-15) : règles, orchestration, câblage.
 * Lecture seule — on signale, on ne corrige jamais.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  compareWithMonerails,
  assessFloat,
  floatThresholdsFromEnv,
} = require("../../src/services/reconciliation/monerailsReconciliationRules");
const { reconcileAgainstMonerails, readBalances } = require("../../src/services/reconciliation/monerailsReconciliationService");

const payout = (over = {}) => ({
  _id: "tx1",
  reference: "PNV-1",
  flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
  status: "processing",
  providerReference: "po_1",
  amountTarget: 25000,
  currencyTarget: "XOF",
  ...over,
});
const found = (canonicalStatus, extra = {}) => ({
  outcome: "ok",
  found: true,
  object: { id: "po_1", status: canonicalStatus === "completed" ? "succeeded" : canonicalStatus, canonicalStatus, amount: 25000, currency: "XOF", ...extra },
});

test("payé chez Monerails, non réglé chez nous ; CRITIQUE si nous avons déclaré l'échec", () => {
  assert.equal(compareWithMonerails(payout(), found("completed")).type, "MONERAILS_SUCCESS_NOT_APPLIED");
  assert.equal(compareWithMonerails(payout(), found("completed")).severity, "high");
  assert.equal(compareWithMonerails(payout({ status: "failed" }), found("completed")).severity, "critical");
});

test("échoué chez Monerails, réglé chez nous ⇒ critique", () => {
  const a = compareWithMonerails(payout({ status: "confirmed" }), found("failed"));
  assert.equal(a.type, "MONERAILS_FAILURE_APPLIED");
  assert.equal(a.severity, "critical");
});

test("montant ou devise relus ≠ ordre envoyé ⇒ écart", () => {
  const a = compareWithMonerails(payout({ status: "confirmed" }), found("completed", { amount: 24000 }));
  assert.equal(a.type, "MONERAILS_AMOUNT_MISMATCH");
  assert.deepEqual(a.expected, { amount: 25000, currency: "XOF" });
});

test("réglé chez nous mais introuvable chez Monerails ⇒ critique ; en cours introuvable ⇒ rien (la reprise s'en charge)", () => {
  assert.equal(compareWithMonerails(payout({ status: "confirmed" }), { outcome: "ok", found: false }).type, "MONERAILS_MISSING_FOR_SETTLED");
  assert.equal(compareWithMonerails(payout(), { outcome: "ok", found: false }), null);
});

test("doublon signalé ; relecture indisponible ⇒ jamais un accord ni un écart", () => {
  assert.equal(compareWithMonerails(payout(), { outcome: "ok", found: true, multiple: true, objects: [{}, {}] }).type, "MONERAILS_DUPLICATE_ORDERS");
  assert.equal(compareWithMonerails(payout(), { outcome: "uncertain" }), null);
  // Opération RÉGLÉE + relecture indisponible : jamais « introuvable ».
  assert.equal(compareWithMonerails(payout({ status: "confirmed" }), { outcome: "uncertain" }), null);
  assert.equal(compareWithMonerails(payout({ status: "confirmed" }), { outcome: "refused", code: "rate_limited" }), null);
});

test("accord : aucun écart", () => {
  assert.equal(compareWithMonerails(payout({ status: "confirmed" }), found("completed")), null);
});

test("anomalie sans donnée personnelle (ni numéro ni nom)", () => {
  const a = compareWithMonerails(payout({ status: "confirmed", recipientPhone: "+2250700000001", nameDestinataire: "Awa" }), found("failed"));
  assert.equal(/0700000001|Awa/.test(JSON.stringify(a)), false);
});

test("solde sous le seuil ⇒ alerte ; seuils lus dans l'environnement", () => {
  assert.deepEqual(floatThresholdsFromEnv({ MONERAILS_FLOAT_ALERT_XOF: "5000000", MONERAILS_FLOAT_ALERT_X: "1", OTHER: "2" }), { XOF: 5000000 });
  const alerts = assessFloat([{ currency: "XOF", available: 1000000 }, { currency: "XAF", available: 10 }], { XOF: 5000000 });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, "MONERAILS_FLOAT_LOW");
  assert.equal(assessFloat([{ currency: "XOF", available: 0 }], { XOF: 1 })[0].severity, "critical");
});

test("solde de forme inconnue : rien d'inventé, entiers mineurs convertis", () => {
  assert.deepEqual(readBalances({ available: [{ currency: "XOF", amount: 15000 }] }), [{ currency: "XOF", available: 15000 }]);
  assert.deepEqual(readBalances({ foo: 1 }), []);
  assert.deepEqual(readBalances({ available: [{ currency: "XOF", amount: "12" }] }), []);
});

test("orchestration : API non prête ⇒ axe SAUTÉ et dit ; sinon relit par référence et compte le non vérifiable", async () => {
  const skipped = await reconcileAgainstMonerails({ env: { APP_ENV: "staging" }, deps: {} });
  assert.equal(skipped.skipped, true);

  const env = { APP_ENV: "staging", MONERAILS_API_KEY: "mr_test_" + "a".repeat(24), MONERAILS_FLOAT_ALERT_XOF: "100" };
  const calls = [];
  const out = await reconcileAgainstMonerails({
    env,
    deps: {
      now: () => Date.parse("2026-12-15T12:00:00Z"),
      findTransactions: async () => [payout({ _id: "a", reference: "PNV-A", status: "confirmed" }), payout({ _id: "b", reference: "PNV-B" })],
      retrieve: async (args) => {
        calls.push(args);
        return args.reference === "PNV-A" ? found("failed") : { outcome: "uncertain" };
      },
      getBalances: async () => [{ currency: "XOF", available: 50 }],
    },
  });

  assert.deepEqual(calls[0], { kind: "payout", reference: "PNV-A" });
  assert.equal(out.checked.monerailsOrders, 1);
  assert.equal(out.checked.monerailsUnverifiable, 1);
  assert.deepEqual(out.anomalies.map((a) => a.type).sort(), ["MONERAILS_FAILURE_APPLIED", "MONERAILS_FLOAT_LOW"]);
});

test("câblage : LECTURE SEULE, et branché dans le tour de réconciliation sans pouvoir l'interrompre", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../src/services/reconciliation/monerailsReconciliationService.js"), "utf8");
  assert.doesNotMatch(src, /\.(save|updateOne|updateMany|create|insertMany|deleteOne|findOneAndUpdate)\(|settleExternalTransaction|ledgerService/);
  const scheduler = fs.readFileSync(path.join(__dirname, "../../src/services/reconciliation/reconciliationScheduler.js"), "utf8");
  assert.match(scheduler, /monerails = await reconcileAgainstMonerails\(\{ sinceHours \}\);/);
  assert.match(scheduler, /mergeReports\(internal, provider, walletLedger, monerails, globalLedger\)/);
});
