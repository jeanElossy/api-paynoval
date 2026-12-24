"use strict";

/**
 * CE QUI SORT VERS LE CLIENT, CE QU'IL PEUT ÉCRIRE, CE QUI VA AU JOURNAL
 * (2026-12-24, points C4, X3, T6 et F1)
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { toClientTransaction } = require("../src/models/transactionSerializer");
const { clientAnnotations } = require("../src/services/transactions/handlers/flowHelpers");
const { requestFacts } = require("../src/services/transactions/shared/requestFacts");
const { buildLockResponsePayload } = require("../src/services/pricing/quoteService");

const src = (rel) => fs.readFileSync(path.join(__dirname, "..", "src", rel), "utf8");

test("le client ne reçoit ni marge, ni trésorerie, ni score de risque", () => {
  const tx = toClientTransaction({
    _id: "t1",
    reference: "PNV-1",
    amount: 100,
    status: "pending",
    pricingSnapshot: { result: { fxRevenue: { amount: 3 } } },
    treasuryRevenue: { totalCad: 4 },
    treasuryUserId: "tr",
    riskScore: 0.7,
    riskReasons: ["NEW_ACCOUNT"],
    adminNote: "client à surveiller",
    idempotencyKey: "cle",
    meta: { treasuryFeeAmount: 2, cancellationFeeSource: "RULE", screen: "transfer", corridorLock: {} },
    metadata: { execution: { inFlight: true }, provider: "monerails" },
  });

  assert.deepEqual(Object.keys(tx).sort(), ["amount", "id", "meta", "metadata", "reference", "status"]);
  assert.deepEqual(tx.meta, { cancellationFeeSource: "RULE", screen: "transfer" });
  assert.deepEqual(tx.metadata, { provider: "monerails" });
});

test("la lecture ne modifie pas le document lu", () => {
  const doc = { _id: "t1", riskScore: 0.7, meta: { treasuryFeeAmount: 2 } };
  toClientTransaction(doc);
  assert.deepEqual(doc, { _id: "t1", riskScore: 0.7, meta: { treasuryFeeAmount: 2 } });
});

test("un client ne peut pas sortir sa transaction du rapprochement, ni écrire un repère du moteur", () => {
  assert.deepEqual(
    clientAnnotations({
      sandbox: true,
      source: "apple_review_sandbox",
      execution: { submittedAt: "2026-01-01" },
      monerailsSync: {},
      corridorLock: { sourceCountry: "CA" },
      screen: { $gt: "" },
      fundsUi: "PayNoval",
    }),
    { fundsUi: "PayNoval" }
  );
  assert.deepEqual(clientAnnotations({ source: "paynoval_mobile", screen: "x".repeat(500) }), {
    source: "paynoval_mobile",
    screen: "x".repeat(80),
  });
  for (const bad of [null, "texte", ["a"]]) assert.deepEqual(clientAnnotations(bad), {});
});

test("ni référence, ni référence prestataire, ni métadonnées libres du client à l'initiation", () => {
  for (const file of ["initiateExternalTransactions", "initiateInternal"]) {
    const code = src(`services/transactions/handlers/${file}.js`);
    assert.doesNotMatch(code, /reference = sanitize\(body\.reference\)|sanitize\(body\.reference\) \|\|/);
    assert.doesNotMatch(code, /body\.providerReference/);
    assert.doesNotMatch(code, /\.\.\.\(isPlainObject\((meta|metadata)\)/);
    assert.doesNotMatch(code, /buildSafeMeta\((meta|metadata),/);
  }
});

test("le journal garde le montant et le trajet, jamais la personne", () => {
  const facts = requestFacts({
    amount: 100,
    currencySource: "CAD",
    toCountry: "CI",
    toEmail: "awa@example.com",
    phoneNumber: "+2250700000000",
    securityQuestion: "Ville ?",
    securityAnswer: "Abidjan",
    recipientInfo: { name: "Awa" },
  });
  assert.deepEqual(facts, { amount: "100", currencySource: "CAD", toCountry: "CI" });

  assert.doesNotMatch(src("controllers/transactionsController.js"), /req\??\.body|req\??\.ip/);
});

test("le verrou de prix rend le prix, pas la règle ni la marge", () => {
  const payload = buildLockResponsePayload({
    doc: {
      quoteId: "q1",
      expiresAt: new Date(),
      request: { amount: 100, fromCurrency: "CAD", toCurrency: "XOF" },
      result: { fee: 2, netFrom: 98, netTo: 43000, appliedRate: 438.7, grossFrom: 100, fxRevenue: { amount: 9 }, feeRevenue: { amount: 2 } },
      ruleApplied: { ruleId: "r1" },
      fxRuleApplied: { markup: 2 },
      debug: { fxComputation: { spreadPerUnit: 9 } },
    },
  });

  const text = JSON.stringify(payload);
  for (const secret of ["ruleApplied", "fxRuleApplied", "debug", "fxRevenue", "feeRevenue", "spread"]) {
    assert.ok(!text.includes(secret), secret);
  }
  // Ce que l'application lit (`utils/pricingLock.js`).
  assert.equal(payload.quoteId, "q1");
  assert.equal(payload.data.result.netTo, 43000);
  assert.equal(payload.feeSource, 2);
});
