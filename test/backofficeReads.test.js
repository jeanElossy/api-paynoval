"use strict";

/** Essai de réglage et extrait comptable : ce qu'ils disent doit être exact, ou refusé. */
const test = require("node:test");
const assert = require("node:assert/strict");

const { computeRiskScore, WEIGHTS } = require("../src/services/risk/riskScore");
const { replayBand, replayPolicy, replayScore } = require("../src/services/risk/policyReplay");
const { readLedgerExport, readPeriod } = require("../src/services/ledger/ledgerExport");

const DEFAULTS = { review: 0.55, weights: {} };
const signals = (...codes) => codes.map((code) => ({ code, weight: WEIGHTS[code] }));

test("rejouer les réglages d'origine redonne la décision du moteur", () => {
  for (const input of [
    { amount: 2000, singleTxLimit: 1000, accountAgeDays: 1, isNewBeneficiary: true, velocity: { countLastHour: 9 } },
    { amount: 10, singleTxLimit: 1000, accountAgeDays: 400, velocity: {} },
    { amount: 950, singleTxLimit: 1000, accountAgeDays: 2, kycLevel: "basic", velocity: null },
  ]) {
    const verdict = computeRiskScore(input);
    assert.equal(replayScore(verdict.reasons, WEIGHTS), verdict.score);
    assert.equal(replayBand(verdict.reasons, DEFAULTS), verdict.band);
  }
});

test("l'essai compte ce qui s'ajoute, ce qui sort, et les refus qu'on ne verrait plus", async () => {
  const transactions = [
    { _id: "a", riskReasons: signals("AMOUNT_OVER_SINGLE_LIMIT", "NEW_BENEFICIARY") },
    { _id: "b", riskReasons: signals("VELOCITY_COUNT_BURST", "NEW_ACCOUNT") },
    { _id: "c", riskReasons: null },
    { _id: "d", riskReasons: [{ code: "SANCTIONED", weight: 1 }] },
  ];
  const asked = [];
  const out = await replayPolicy({
    transactions,
    current: DEFAULTS,
    proposed: { review: 0.5, weights: { AMOUNT_OVER_SINGLE_LIMIT: 0.1 } },
    countRejected: async (ids) => asked.push(...ids),
  });
  assert.deepEqual(out, { read: 4, notScored: 2, reviewedNow: 1, reviewedAfter: 1, added: 1, removed: 1, missedRefusals: 1 });
  assert.deepEqual(asked, ["a"]);
});

const entry = (direction, amount, currency = "XOF") => ({ _id: "1", transactionId: "t", createdAt: new Date(), direction, amount, currency });
const ledger = (rows) => {
  const query = { sort: () => query, limit: (n) => { query.n = n; return query; }, select: () => query, lean: async () => rows.slice(0, query.n) };
  return { find: (filter) => { query.filter = filter; return query; }, query };
};
const period = { from: "2026-12-01", to: "2026-12-31" };

test("l'extrait totalise au centime, par devise, et sans la simulation", async () => {
  const LedgerEntry = ledger([entry("DEBIT", "0.1", "CAD"), entry("DEBIT", "0.2", "CAD"), entry("CREDIT", "0.3", "CAD"), entry("DEBIT", "5")]);
  const { totals } = await readLedgerExport({ LedgerEntry, ...period });
  assert.deepEqual(totals, [
    { currency: "CAD", debit: "0.3", credit: "0.3", balanced: true },
    { currency: "XOF", debit: "5", credit: "0", balanced: false },
  ]);
  assert.deepEqual(LedgerEntry.query.filter.mode, { $ne: "sandbox" });
  assert.equal(LedgerEntry.query.filter.createdAt.$lt.toISOString(), "2027-01-01T00:00:00.000Z");
});

test("un extrait trop long est refusé, jamais coupé", async () => {
  const LedgerEntry = ledger([entry("DEBIT", "1"), entry("CREDIT", "1"), entry("DEBIT", "1")]);
  await assert.rejects(readLedgerExport({ LedgerEntry, ...period, maxRows: 2 }), { code: "PERIOD_TOO_LARGE" });
  await assert.rejects(readLedgerExport({ LedgerEntry: ledger([entry("DEBIT", "abc")]), ...period }), { code: "LEDGER_UNREADABLE" });
  for (const bad of [{ from: "2026-12-31", to: "2026-12-01" }, { from: "hier", to: "2026-12-01" }, { from: "2026-01-01", to: "2026-12-31" }, {}]) {
    assert.throws(() => readPeriod(bad), { status: 400 });
  }
});
