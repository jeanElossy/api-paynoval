"use strict";

/**
 * Criblage Sumsub de la transaction et de sa contrepartie (2026-12-15).
 * Avant : relance du seul contrôle de l'expéditeur, toujours « propre ».
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  buildTransactionPayload,
  decideFromSumsubTransaction,
  screenWithSumsubTransactionMonitoring,
  accountHash,
} = require("../src/services/risk/sumsubTransactionScreening");

const recipient = { schema: "Person", properties: { name: ["Awa Koné"], country: ["SN"], phone: ["+221771234567"] } };
const input = { user: { _id: "u1" }, amount: 25000, currencyCode: "XOF", phoneNumber: "+221771234567" };

test("décision en FERMETURE : seul GREEN terminé est propre ; RED / reject bloque ; tout le reste = revue", () => {
  assert.deepEqual(
    decideFromSumsubTransaction({ review: { reviewStatus: "completed", reviewResult: { reviewAnswer: "GREEN" } } }),
    { blocked: false, reviewRequired: false, reason: "SUMSUB_TM_APPROVED" }
  );
  assert.equal(decideFromSumsubTransaction({ review: { reviewResult: { reviewAnswer: "RED" } } }).blocked, true);
  assert.equal(decideFromSumsubTransaction({ scoringResult: { action: "reject" } }).blocked, true);
  for (const r of [
    { review: { reviewStatus: "onHold" } },
    { review: { reviewStatus: "pending" } },
    { review: { reviewStatus: "completed", reviewResult: { reviewAnswer: "GREEN" } }, scoringResult: { action: "onHold" } },
    {},
    null,
  ]) {
    const d = decideFromSumsubTransaction(r);
    assert.equal(d.blocked, false);
    assert.equal(d.reviewRequired, true, JSON.stringify(r));
  }
});

test("données minimales : nom et pays du bénéficiaire, numéro en EMPREINTE seulement", () => {
  const built = buildTransactionPayload({ txnId: "pnv-1", externalUserId: "u1", recipient, amount: 25000, currency: "xof", phoneNumber: "+221771234567", now: new Date("2026-12-15T10:00:00Z") });
  assert.equal(built.ok, true);
  const { data, options } = built.body;
  assert.deepEqual(options, { async: false });
  assert.equal(data.counterparty.fullName, "Awa Koné");
  assert.deepEqual(data.counterparty.address, { country: "SEN" });
  assert.equal(data.counterparty.paymentMethod.accountIdHash, accountHash("+221771234567"));
  assert.equal(JSON.stringify(built.body).includes("771234567"), false, "le numéro ne part jamais en clair");
  assert.deepEqual(data.info, { direction: "out", amount: 25000, currencyType: "fiat", currencyCode: "XOF" });
  assert.equal(data.txnDate, "2026-12-15 10:00:00+0000");
});

test("sans nom de bénéficiaire, sans montant ou sans identifiant : non vérifiable ⇒ revue, rien n'est envoyé", async () => {
  let called = 0;
  const request = async () => {
    called += 1;
    return {};
  };
  const noName = await screenWithSumsubTransactionMonitoring({ queries: {}, input, applicantId: "app1", request });
  assert.equal(noName.reviewRequired, true);
  assert.equal(noName.checked, false);
  const noApplicant = await screenWithSumsubTransactionMonitoring({ queries: { recipient }, input, applicantId: "", request });
  assert.equal(noApplicant.reason, "SUMSUB_APPLICANT_ID_MISSING");
  assert.equal(called, 0);
});

test("transaction soumise au bon point d'accès ; un rejet de Sumsub BLOQUE", async () => {
  const calls = [];
  const out = await screenWithSumsubTransactionMonitoring({
    queries: { recipient },
    input,
    applicantId: "app 1",
    newTxnId: () => "abc",
    request: async (args) => {
      calls.push(args);
      return { review: { reviewStatus: "completed", reviewResult: { reviewAnswer: "RED" } } };
    },
  });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/resources/api/tm/applicants/app%201/txns");
  assert.equal(calls[0].body.data.txnId, "pnv-abc");
  assert.equal(out.blocked, true);
});

test("câblage : le criblage passe par la transaction Sumsub, prend en compte un rejet, ne journalise aucun corps de réponse", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/services/risk/sanctionsScreening.js"), "utf8");
  const route = src.slice(src.indexOf('if (provider === "sumsub") {'), src.indexOf('if (provider === "complyadvantage")'));
  assert.match(route, /screenWithSumsubTransactionMonitoring\(/);
  assert.doesNotMatch(route, /callSumsubAml\(/);
  assert.match(src, /if \(providerResult\.blocked === true && !outcome\.blocked\) \{/);
  assert.doesNotMatch(src, /message: err\?\.response\?\.data/);
  assert.match(src, /data: bodyString \|\| undefined,/);
  assert.match(src, /maxRedirects: 0,/);
});
