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

/* ── L'e-mail de l'autre client (2026-12-30) ─────────────────────────────── */

const { createListInternal } = require("../src/services/transactions/handlers/listInternal");

const SENDER = "64b7f0c2a1b2c3d4e5f60799";
const RECEIVER = "64b7f0c2a1b2c3d4e5f60718";
const transfer = (over = {}) => ({
  _id: "t1", sender: SENDER, receiver: RECEIVER,
  senderName: "Jean", senderEmail: "Moi@example.com", nameDestinataire: "Awa Koné", recipientEmail: "awa.kone@example.com",
  meta: { senderEmail: "moi@example.com", recipientInfo: { email: "awa.kone@example.com", name: "Awa" }, note: "merci", list: ["awa.kone@example.com"] },
  metadata: { toEmail: "awa.kone@example.com" },
  ...over,
});

test("l'expéditeur garde son e-mail, celui du destinataire est masqué partout", () => {
  const doc = transfer();
  const tx = toClientTransaction(doc, SENDER);
  assert.equal(tx.senderEmail, "Moi@example.com");
  assert.equal(tx.recipientEmail, "aw******@example.com");
  assert.equal(tx.nameDestinataire, "Awa Koné");
  assert.doesNotMatch(JSON.stringify(tx), /awa\.kone@/i);
  assert.equal(tx.meta.senderEmail, "moi@example.com");
  assert.equal(tx.meta.note, "merci");
  // Le document lu n'est jamais modifié.
  assert.deepEqual(doc, transfer());
});

test("le destinataire garde le sien, celui de l'expéditeur est masqué", () => {
  const tx = toClientTransaction(transfer(), RECEIVER);
  assert.equal(tx.recipientEmail, "awa.kone@example.com");
  assert.equal(tx.senderEmail, "mo**@example.com");
  assert.doesNotMatch(JSON.stringify(tx), /moi@/i);
});

test("un destinataire sans nom ne laisse pas passer son e-mail à la place", () => {
  assert.equal(toClientTransaction(transfer({ nameDestinataire: "awa.kone@example.com" }), SENDER).nameDestinataire, "aw******@example.com");
});

test("lecteur inconnu : tout est masqué", () => {
  assert.doesNotMatch(JSON.stringify(toClientTransaction(transfer())), /awa\.kone@|moi@/i);
});

test("hors PayNoval, l'adresse saisie par l'expéditeur lui reste", () => {
  assert.equal(toClientTransaction(transfer({ receiver: null }), SENDER).recipientEmail, "awa.kone@example.com");
});

test("la liste passe bien le LECTEUR au masquage (jamais l'index de la ligne)", async () => {
  const chain = { sort: () => chain, skip: () => chain, limit: () => chain, lean: async () => [transfer(), transfer({ _id: "t2" })] };
  const list = createListInternal({ Transaction: { find: () => chain, countDocuments: async () => 2, schema: { path: () => true } } });
  const body = await new Promise((resolve, reject) =>
    list({ user: { id: SENDER, _id: SENDER }, query: {} }, { json: resolve, status: () => ({ json: resolve }) }, reject)
  );
  assert.equal(body.data.length, 2);
  for (const tx of body.data) {
    assert.equal(tx.senderEmail, "Moi@example.com");
    assert.equal(tx.recipientEmail, "aw******@example.com");
  }
});

test("le détail aussi", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/services/transactions/handlers/getTransaction.js"), "utf8");
  assert.match(src, /toClientTransaction\(tx, userId\)/);
});
