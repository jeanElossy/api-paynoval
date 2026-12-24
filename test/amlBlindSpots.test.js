"use strict";

/**
 * ANGLES MORTS DE L'AML (2026-12-24) : dépôt « à revoir » lancé quand même,
 * plafond des dépôts simultanés, invités jamais criblés, plafond sans devise,
 * fractionnement en CAD, alertes invisibles, cumul faux, motif révélé au client.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const db = require("../src/config/db");
db.getTxConn = () => ({ readyState: 1, models: {}, startSession: async () => null });
db.getUsersConn = () => ({ readyState: 1, models: {} });

const src = (rel) => fs.readFileSync(path.join(__dirname, "../src", rel), "utf8");
const {
  assertDepositNotUnderReview,
  assertDepositWithinLimits,
} = require("../src/services/transactions/handlers/initiateExternalTransactions");

test("un dépôt « à revoir » ne part pas, sans dire pourquoi", () => {
  assert.throws(() => assertDepositNotUnderReview({ verdict: { band: "review", score: 0.6 }, mode: "live" }), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.code, "DEPOSIT_NOT_ACCEPTED");
    assert.doesNotMatch(err.message, /score|risque|0\.6/i);
    return true;
  });
  assertDepositNotUnderReview({ verdict: { band: "allow" }, mode: "live" });
  assertDepositNotUnderReview({ verdict: null, mode: "live" });
  assertDepositNotUnderReview({ verdict: { band: "review" }, mode: "sandbox" });
});

test("dépôts simultanés : celui qui dépasse est fermé avant l'opérateur", async () => {
  const tx = { _id: "t1", status: "processing", async save() { this.saved = true; } };
  const notified = [];
  const refusal = Object.assign(new Error("plafond"), { status: 403, code: "LIMIT_ROLLING_24H" });
  const args = { tx, userId: "u", operation: "DEPOSIT", rail: "mobilemoney", currency: "XOF", amount: 10, notify: async (_t, s) => notified.push(s) };

  await assert.rejects(
    assertDepositWithinLimits({ ...args, limits: { assertWithinLimits: async (a) => { assert.equal(a.transactionId, "t1"); throw refusal; } } }),
    { code: "LIMIT_ROLLING_24H" }
  );
  assert.equal(tx.status, "failed");
  assert.equal(tx.saved, true);
  assert.deepEqual(notified, ["failed"]);

  const handler = src("services/transactions/handlers/initiateExternalTransactions.js");
  const inbound = handler.slice(handler.indexOf("async function initiateInboundExternal("));
  assert.ok(inbound.indexOf("await assertDepositWithinLimits(") < inbound.indexOf("submitExternalExecution({"));
  assert.ok(inbound.indexOf("assertDepositNotUnderReview(") < inbound.indexOf("Transaction.create("));
});

/* ---------------------------------------------------------------- invités */

const screening = require("../src/services/risk/sanctionsScreening");
let verdict = {};
const screened = [];
const realScreen = screening.screenTransactionCounterparties;
screening.screenTransactionCounterparties = async (input) => {
  screened.push(input);
  return verdict;
};
delete require.cache[require.resolve("../src/middleware/publicCollectionAml")];
const publicAml = require("../src/middleware/publicCollectionAml");
screening.screenTransactionCounterparties = realScreen;

async function guest(body) {
  const out = { passed: false };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await publicAml({ body: { donorName: "Awa Koné", phoneNumber: "+2250700000001", country: "CI", ...body } }, res, () => (out.passed = true));
  return out;
}

test("invité « à revoir » : refusé, rien n'est encaissé", async () => {
  verdict = { enabled: true, checked: false, reviewRequired: true, reason: "SUMSUB_APPLICANT_ID_MISSING" };
  const out = await guest({ amount: 1000, currency: "XOF" });
  assert.equal(out.passed, false);
  assert.equal(out.body.code, "SCREENING_BLOCKED");
  assert.equal(screened.at(-1).guest, true);
  assert.equal(screened.at(-1).amount, 1000);

  verdict = { enabled: true, checked: true, blocked: false, reviewRequired: false };
  assert.equal((await guest({ amount: 1000, currency: "XOF" })).passed, true);
});

test("le plafond invité a une devise", async () => {
  verdict = { enabled: false };
  assert.equal((await guest({ amount: 250000, currency: "FCFA" })).passed, true);
  assert.equal((await guest({ amount: 250000, currency: "CAD" })).body.code, "PUBLIC_COLLECTION_LIMIT");
  assert.equal((await guest({ amount: 10, currency: "NGN" })).body.code, "PUBLIC_COLLECTION_CURRENCY");
  assert.equal(publicAml.plafond("CAD", { PUBLIC_COLLECTION_MAX_AMOUNT: "250000" }), 500);
  assert.equal(publicAml.plafond("XOF", { PUBLIC_COLLECTION_MAX_AMOUNT: "100000" }), 100000);
  assert.equal(publicAml.plafond("CAD", { PUBLIC_COLLECTION_MAX_AMOUNT_CAD: "300" }), 300);
});

test("Sumsub crible l'invité par son nom, sans son numéro en clair, et décide", async () => {
  const { screenGuestPayerWithSumsub, GUEST_PATH } = require("../src/services/risk/sumsubTransactionScreening");
  const calls = [];
  const run = (response, user = { fullName: "Awa Koné", country: "CI" }) =>
    screenGuestPayerWithSumsub({
      input: { user, amount: 1000, currencyCode: "XOF", phoneNumber: "+2250700000001" },
      request: async (r) => (calls.push(r), response),
    });

  const ok = await run({ review: { reviewStatus: "completed", reviewResult: { reviewAnswer: "GREEN" } } });
  assert.deepEqual([ok.checked, ok.blocked, ok.reviewRequired], [true, false, false]);
  assert.equal(calls[0].path, GUEST_PATH);
  assert.equal(calls[0].body.info.direction, "in");
  assert.equal(calls[0].body.counterparty.fullName, "Awa Koné");
  assert.doesNotMatch(JSON.stringify(calls[0].body), /0700000001/);

  assert.equal((await run({ review: { reviewResult: { reviewAnswer: "RED" } } })).blocked, true);
  assert.equal((await run({})).reviewRequired, true, "réponse illisible ⇒ jamais « propre »");
  assert.equal((await run({}, { fullName: "" })).checked, false);
});

/* ------------------------------------------------------------ surveillance */

test("le fractionnement est surveillé en dollars canadiens", () => {
  assert.match(src("services/risk/monitoringConsumer.js"), /\n  CAD: Number\(process\.env\.AML_REPORTING_THRESHOLD_CAD \|\| 10000\)/);
});

test("chaque alerte écrite par l'AML porte un code que la page conformité affiche", () => {
  const aml = src("middleware/aml.js");
  const codes = [...aml.matchAll(/alertDetails\(body, "(\w+)"/g)].map((m) => m[1]);
  assert.ok(codes.length >= 9, codes.join());
  const table = src("controllers/internalAdminCompliance.controller.js").split("COMPLIANCE_ALERT_CODES = Object.freeze([")[1].split("]);")[0];
  const { LIMIT_CODES } = require("../src/services/limits/limitPolicy");
  for (const code of [...codes, LIMIT_CODES.PER_TRANSACTION, LIMIT_CODES.ROLLING_24H, LIMIT_CODES.ROLLING_30D]) {
    assert.ok(table.includes(`"${code}"`), `${code} serait invisible`);
  }
  assert.match(aml, /alertDetails\(body, blacklistHit\.code/);
  assert.match(aml, /alertDetails\(body, limitCheck\.code/);
});

test("le client n'apprend ni la liste, ni le score", () => {
  const aml = src("middleware/aml.js");
  const answers = [...aml.matchAll(/res\.status\(\d+\)\.json\(\{[\s\S]*?\n\s*\}\);/g)].map((m) => m[0]).join("\n");
  for (const leak of ["PEP_SANCTIONED", "SANCTIONS_SCREENING_BLOCKED", "blacklistHit", "RISKY_COUNTRY", "score", "AML_STRUCTURING", "surveillance"]) {
    assert.ok(!answers.includes(leak), leak);
  }
  assert.equal((aml.match(/return refuseNeutrally\(res\);/g) || []).length, 7);
  assert.doesNotMatch(aml, /AML_SECURITY_CHALLENGE/);
});

test("le cumul AML ne compte que ce que le compte a envoyé, non revenu, dans sa devise", async () => {
  const mongoose = require("mongoose");
  const aml = require("../src/services/aml");
  let match;
  const Model = {
    countDocuments: async () => 0,
    aggregate: async ([stage]) => ((match = stage.$match), []),
    find: () => ({ select() { return this; }, lean: async () => [] }),
  };
  await aml.getUserTransactionsStats("64b000000000000000000001", "paynoval", "CAD", { Model, CagnotteModel: { aggregate: async () => [] } });

  const parts = match.$and || [match];
  const user = parts.find((p) => p.userId);
  assert.ok(user.userId instanceof mongoose.Types.ObjectId, "un texte ne trouve rien dans une agrégation");
  assert.ok(parts.find((p) => p.status).status.$nin.includes("cancelled"));
  const text = JSON.stringify(match);
  assert.doesNotMatch(text, /receiver|currencyTarget|feeSource/);
});

test("Bénin, Togo, Niger et Guinée-Bissau sont criblés avec leur pays", () => {
  const { normalizeCountry } = screening;
  assert.deepEqual(["Bénin", "Togo", "Niger", "Guinée-Bissau"].map(normalizeCountry), ["BJ", "TG", "NE", "GW"]);
});
