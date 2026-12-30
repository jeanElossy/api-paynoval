"use strict";

/**
 * Failles prouvées en attaquant un banc jetable (cagnottes, trésorerie, tarifs) le
 * 2026-12-30. Chaque test rejoue l'attaque sur la logique qui l'arrête.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { floorMoney, fitsCurrency } = require("../src/utils/money");
const { computeQuote } = require("../src/services/pricing/pricingEngine");
const { buildRequest } = require("../src/services/pricing/quoteService");
const { computeRefundAmounts } = require("../src/services/ledger/cagnotteLegs");
const { validateProposedRule } = require("../src/services/pricing/ruleValidation");
const { isSameWithdrawal } = require("../src/controllers/cagnotteVaultWithdrawalSettlementController");
const { executeAdminAdjustment } = require("../src/services/adminAdjustmentExecutionService");

const RATE = 440; // 1 CAD = 440 XOF

const quote = (amount, fromCurrency, toCurrency) =>
  computeQuote({
    req: { txType: "TRANSFER", method: "INTERNAL", provider: "paynoval", amount, fromCurrency, toCurrency },
    rules: [{ _id: "r", active: true, scope: { fromCurrency: "ALL", toCurrency: "ALL" }, fee: { mode: "NONE" }, fx: { mode: "PASS_THROUGH" } }],
    getMarketRate: async (from) => (from === "XOF" ? 1 / RATE : RATE),
  });

test("ce que le client reçoit après un change s'arrondit vers le bas", async () => {
  assert.equal(floorMoney(0.0067, "CAD"), 0);
  assert.equal(floorMoney(4386.8, "XOF"), 4386);
  assert.equal(floorMoney(0.29, "CAD"), 0.29, "le flottant ne coûte pas un cent");
  assert.equal(floorMoney(1.1 + 2.2, "CAD"), 3.3);

  for (const amount of [5, 7, 30, 101, 9999]) {
    const { result } = await quote(amount, "XOF", "CAD");
    assert.ok(result.netTo * RATE <= amount + 1e-6, `${amount} F donnent ${result.netTo} $`);
  }
});

test("un montant qui ne vaut aucune unité à l'arrivée est refusé, pas arrondi à un cent", async () => {
  await assert.rejects(quote(3, "XOF", "CAD"), (err) => err.status === 400 && err.code === "AMOUNT_TOO_SMALL");
});

test("même devise : aucun cent perdu", async () => {
  assert.equal((await quote(0.29, "CAD", "CAD")).result.netTo, 0.29);
  assert.equal((await quote(1000.1, "CAD", "CAD")).result.netTo, 1000.1);
});

test("rembourser en miettes ne rend jamais plus que la part remboursée", () => {
  const base = { sourceCurrency: "CAD", targetCurrency: "XOF", netSource: 1, netTarget: 440 };
  const refund = (state, requestedTarget) => computeRefundAmounts({ ...base, ...state, requestedTarget });

  // L'attaque : 3 F par 3 F, chaque fragment rendait un cent (4,40 F).
  assert.throws(() => refund({}, 3), (err) => err.code === "REFUND_TOO_SMALL");

  // 7 F valent 1,59 cent : arrondi au plus proche, chacun en rendait 2 (8,80 F).
  let refundedSource = 0;
  let refundedTarget = 0;
  while (refundedTarget < 440) {
    const out = refund({ refundedSource, refundedTarget }, Math.min(7, 440 - refundedTarget));
    refundedSource = Math.round((refundedSource + out.refundSource) * 100) / 100;
    refundedTarget += out.refundTarget;
    assert.ok(refundedSource * RATE <= refundedTarget + 1e-6, `${refundedSource} $ rendus pour ${refundedTarget} F`);
  }
  assert.equal(refundedSource, 1, "le dernier fragment solde exactement");
});

test("un rejeu de retrait n'est reconnu que pour le même coffre, le même montant et la même nature", () => {
  const intent = { userId: "u", vaultId: "v", amount: 992, currency: "XOF" };
  const done = { userId: "u", vaultId: "v", credit: { amount: "992", currency: "XOF" }, meta: { settlementKind: "cagnotte_vault_withdrawal" } };

  assert.equal(isSameWithdrawal(done, intent), true);
  assert.equal(isSameWithdrawal({ ...done, vaultId: "autre" }, intent), false);
  assert.equal(isSameWithdrawal({ ...done, userId: "autre" }, intent), false);
  assert.equal(isSameWithdrawal({ ...done, credit: { amount: 100, currency: "XOF" } }, intent), false);
  assert.equal(isSameWithdrawal({ ...done, credit: { amount: 992, currency: "CAD" } }, intent), false);
  // Frais de clôture : même collection, clé devinable, crédit nul.
  assert.equal(isSameWithdrawal({ ...done, meta: { settlementKind: "cagnotte_closure_fee_credit" } }, intent), false);
});

test("un tableau ou « vrai » n'est pas un montant", () => {
  const base = { txType: "TRANSFER", method: "INTERNAL", fromCurrency: "XOF", toCurrency: "XOF" };
  for (const amount of [[5], true, {}, "1e400", null]) assert.ok(Number.isNaN(buildRequest({ ...base, amount }).amount), JSON.stringify(amount));
  assert.equal(buildRequest({ ...base, amount: "1000" }).amount, 1000);
});

test("un ajustement s'exécute au montant approuvé, ou pas du tout", async () => {
  assert.equal(fitsCurrency(100.5, "XOF"), false);
  assert.equal(fitsCurrency(100.5, "CAD"), true);
  assert.equal(fitsCurrency(0.29, "CAD"), true);

  const id = "aa00000000000000000000f1";
  await assert.rejects(
    executeAdminAdjustment({ adjustmentId: id, userId: id, direction: "credit", amount: 100.5, currency: "XOF", reason: "essai" }),
    (err) => err.status === 422 && /100\.5/.test(err.message)
  );
});

test("les bornes d'une règle couvrent la part fixe, le minimum et la tranche", () => {
  const rule = (extra) => ({ name: "r", scope: { fromCurrency: "XOF", toCurrency: "XOF" }, fee: { mode: "NONE" }, fx: { mode: "PASS_THROUGH" }, ...extra });

  assert.equal(validateProposedRule(rule({ fee: { mode: "FIXED", fixed: 300 } })).ok, true);
  assert.equal(validateProposedRule(rule({ fee: { mode: "FIXED", fixed: 1e12 } })).ok, false);
  assert.equal(validateProposedRule(rule({ fee: { mode: "PERCENT", percent: 1, minFee: 1e12 } })).ok, false);
  assert.equal(validateProposedRule(rule({ amountRange: { min: -10, max: -1 } })).ok, false);
  assert.equal(validateProposedRule(rule({ amountRange: { min: 0, max: null } })).ok, true);
});

test("rejouer une création de tarif ne publie jamais deux règles", async () => {
  const db = require("../src/config/db");
  const original = db.getPricingModel;
  const rules = new Map();
  const request = { _id: "demande-1", action: "create", ruleId: null, status: "failed", approvedBy: { staffId: "b" }, proposed: { name: "r", scope: { fromCurrency: "XOF", toCurrency: "XOF" }, fee: { mode: "NONE" }, fx: { mode: "PASS_THROUGH" } } };
  const models = {
    PricingRule: {
      // Les deux rejeux lisent avant que l'un ait écrit : seule l'unicité de `_id` tranche.
      findOne: async () => null,
      findById: async (id) => rules.get(id) || null,
      create: async (fields) => {
        const _id = fields._id ?? `auto-${rules.size}`;
        if (rules.has(_id)) throw Object.assign(new Error("doublon"), { code: 11000 });
        rules.set(_id, { ...fields, _id });
        return rules.get(_id);
      },
    },
    PricingRuleVersion: { create: async (v) => v, findOne: async () => ({ versionNumber: 1 }) },
    PricingChangeRequest: { findById: async () => request, findByIdAndUpdate: async () => request },
  };

  const path = require.resolve("../src/services/pricing/governanceService");
  delete require.cache[path];
  db.getPricingModel = (name) => models[name];
  try {
    const { retryApply } = require(path);
    await Promise.all([1, 2, 3].map(() => retryApply({ requestId: "demande-1", actor: { _id: "c" } })));
    assert.equal(rules.size, 1);
    assert.ok(rules.has("demande-1"));
  } finally {
    db.getPricingModel = original;
    delete require.cache[path];
  }
});
