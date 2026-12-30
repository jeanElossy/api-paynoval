"use strict";

/**
 * Per-account limits are APPLIED (2026-10-18). Before, the back office let an
 * admin "cap" an account and nothing enforced it.
 *
 *   · lower than the policy  ⇒ applies at once;
 *   · higher than the policy ⇒ applies only once approved by ANOTHER person,
 *     for this exact revision;
 *   · other currency ⇒ does not apply (no invented conversion);
 *   · unreadable ⇒ the operation is refused (fail closed).
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { readAccountLimits, applyAccountLimits, applyReviewLimits, REVIEW_SHARE } = require("../../src/services/limits/accountLimits");
const { createLimitService } = require("../../src/services/limits/limitService");
const { DEFAULT_LIMITS } = require("../../src/services/limits/limitCatalog");

const POLICY = { operation: "WITHDRAW", rail: "mobilemoney", currency: "XOF", perTransaction: 500_000, rolling24h: 2_000_000, rolling30d: 10_000_000 };

test("nothing set ⇒ no override", () => {
  assert.equal(readAccountLimits(null, "XOF"), null);
  assert.equal(readAccountLimits({ daily: null, monthly: null, perTransaction: null }, "XOF"), null);
});

test("a LOWER value applies at once, without approval", () => {
  const acc = readAccountLimits({ daily: 100_000, currency: "XOF", revision: 1, updatedBy: "a" }, "XOF");
  const eff = applyAccountLimits(POLICY, acc);
  assert.equal(eff.rolling24h, 100_000);
  assert.equal(eff.sources.rolling24h, "account");
  assert.equal(eff.perTransaction, 500_000);
  assert.equal(eff.elevationPending, false);
});

test("a HIGHER value is ignored until approved by another person", () => {
  const raw = { perTransaction: 900_000, currency: "XOF", revision: 2, updatedBy: "a" };
  const pending = applyAccountLimits(POLICY, readAccountLimits(raw, "XOF"));
  assert.equal(pending.perTransaction, 500_000);
  assert.equal(pending.elevationPending, true);

  const selfApproved = readAccountLimits({ ...raw, approvedBy: "a", approvedAt: new Date(), approvedRevision: 2 }, "XOF");
  assert.equal(applyAccountLimits(POLICY, selfApproved).perTransaction, 500_000, "four eyes: the author cannot approve");

  const stale = readAccountLimits({ ...raw, approvedBy: "b", approvedAt: new Date(), approvedRevision: 1 }, "XOF");
  assert.equal(applyAccountLimits(POLICY, stale).perTransaction, 500_000, "an edit voids the approval");

  const approved = readAccountLimits({ ...raw, approvedBy: "b", approvedAt: new Date(), approvedRevision: 2 }, "XOF");
  const eff = applyAccountLimits(POLICY, approved);
  assert.equal(eff.perTransaction, 900_000);
  assert.equal(eff.sources.perTransaction, "account_elevated");
});

test("an override in another currency does not apply", () => {
  const acc = readAccountLimits({ daily: 10, currency: "EUR", revision: 1 }, "EUR");
  assert.equal(applyAccountLimits(POLICY, acc).rolling24h, 2_000_000);
});

test("missing override currency ⇒ the account currency", () => {
  assert.equal(readAccountLimits({ daily: 10 }, "xof").currency, "XOF");
});

function service(loadAccount, rows = []) {
  return createLimitService({
    now: () => Date.parse("2026-10-18T12:00:00Z"),
    // Le service lit les plafonds du compte ET la période d'un nouveau téléphone.
    loadAccount: async () => ({ limits: await loadAccount() }),
    policyService: { getActivePolicy: async () => ({ limits: DEFAULT_LIMITS, version: 0, source: "default" }) },
    models: { Transaction: { find: () => ({ select: () => ({ lean: async () => rows }) }) }, CagnotteSettlement: null },
  });
}

test("the engine REFUSES an operation above the account cap", async () => {
  const s = service(async () => readAccountLimits({ perTransaction: 1000, currency: "XOF", revision: 1, updatedBy: "a" }, "XOF"));
  const out = await s.checkLimit({ userId: "u", operation: "WITHDRAW", rail: "mobilemoney", currency: "XOF", amount: 1001 });
  assert.equal(out.allowed, false);
  assert.equal(out.code, "LIMIT_PER_TRANSACTION");
  assert.equal(out.limitSources.perTransaction, "account");
});

test("'Mes plafonds' shows the account cap and its source — the screen and the refusal agree", async () => {
  const s = service(async () => readAccountLimits({ daily: 5000, currency: "XOF", revision: 1, updatedBy: "a" }, "XOF"));
  const d = await s.describeLimits({ userId: "u", currency: "XOF" });
  const w = d.limits.find((l) => l.operation === "WITHDRAW" && l.rail === "mobilemoney");
  assert.equal(w.daily.limit, 5000);
  assert.equal(w.sources.rolling24h, "account");
});

test("unreadable account limits ⇒ the check throws (the AML middleware refuses in 503)", async () => {
  const s = service(async () => { throw new Error("users db down"); });
  await assert.rejects(s.checkLimit({ userId: "u", operation: "WITHDRAW", rail: "mobilemoney", currency: "XOF", amount: 1 }));
});

// ── Revue de conformité : plafonds réduits (2026-12-30) ─────────────────────

const RAW = { perTransaction: 1_000_000, daily: 9_000_000, monthly: 90_000_000, currency: "XOF", revision: 2, updatedBy: "a", approvedBy: "b", approvedAt: new Date(), approvedRevision: 2 };
const reviewed = (restricted, raw = null) => createLimitService({
  now: () => Date.parse("2026-12-30T12:00:00Z"),
  loadAccount: async () => ({ limits: raw && readAccountLimits(raw, "XOF"), restricted }),
  policyService: { getActivePolicy: async () => ({ limits: DEFAULT_LIMITS, version: 0, source: "default" }) },
  models: { Transaction: { find: () => ({ select: () => ({ lean: async () => [] }) }) }, CagnotteSettlement: null },
});
const half = Math.floor(DEFAULT_LIMITS.WITHDRAW.mobilemoney.XOF.perTransaction * REVIEW_SHARE);
const withdraw = (s, amount) => s.checkLimit({ userId: "u", operation: "WITHDRAW", rail: "mobilemoney", currency: "XOF", amount });

test("en revue : l'opération au-dessus de la part réduite est refusée, la même passe sans revue", async () => {
  assert.equal((await withdraw(reviewed(true), half)).allowed, true);
  const refused = await withdraw(reviewed(true), half + 1);
  assert.deepEqual([refused.allowed, refused.code, refused.limit], [false, "LIMIT_PER_TRANSACTION", half]);
  assert.equal((await withdraw(reviewed(false), half + 1)).allowed, true);
});

test("en revue : l'écran et le refus disent le même chiffre, sur toutes les opérations", async () => {
  const { limits } = await reviewed(true).describeLimits({ userId: "u", currency: "XOF" });
  for (const row of limits) {
    const policy = DEFAULT_LIMITS[row.operation][row.rail].XOF;
    assert.equal(row.perTransaction, Math.floor(policy.perTransaction * REVIEW_SHARE));
    assert.equal(row.daily.limit, Math.floor(policy.rolling24h * REVIEW_SHARE));
    assert.equal(row.monthly.limit, Math.floor(policy.rolling30d * REVIEW_SHARE));
  }
});

test("en revue : un relèvement approuvé ne protège pas, un plafond plus bas reste le plus bas", () => {
  const raised = applyAccountLimits(POLICY, readAccountLimits(RAW, "XOF"));
  assert.equal(applyReviewLimits(raised, POLICY, true).rolling24h, Math.floor(POLICY.rolling24h * REVIEW_SHARE));
  const lowered = applyAccountLimits(POLICY, readAccountLimits({ daily: 10, currency: "XOF", revision: 1 }, "XOF"));
  assert.equal(applyReviewLimits(lowered, POLICY, true).rolling24h, 10);
});

test("rien de ce que lit le client ne révèle une revue", async () => {
  const seen = JSON.stringify([await reviewed(true).describeLimits({ userId: "u", currency: "XOF" }), await withdraw(reviewed(true), half + 1)]);
  assert.match(seen, /"account"/);
  assert.doesNotMatch(seen, /restrict|review|risk|compliance/i);
});
