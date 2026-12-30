"use strict";

/**
 * Coût du prestataire et marge réelle (2026-12-30) : un coût non lu reste
 * inconnu et ne compte dans aucune marge ; un coût connu ne change plus.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const rules = require("../../src/services/providerCosts/providerCostRules");
const { collectProviderCosts, runProviderCostsOnce } = require("../../src/services/providerCosts/providerCostCollector");
const { readProviderMargin, pickWindow } = require("../../src/services/providerCosts/providerMargin");
const { forgetBalance, readProviderBalance } = require("../../src/services/providerCosts/providerBalance");
const buildProviderCost = require("../../src/models/ProviderCost");

const NOW = Date.parse("2026-12-30T12:00:00Z");
const ENV = { APP_ENV: "staging", MONERAILS_API_KEY: "mr_test_abcdefghijklmnop" };

const snapshot = (from, to, extra = {}) => ({ request: { fromCurrency: from, toCurrency: to }, result: extra });

const depositTx = (over = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
  reference: "DEP1",
  providerReference: "col_1",
  confirmedAt: new Date(NOW),
  amountSource: "10000",
  currencySource: "XOF",
  pricingSnapshot: snapshot("XOF", "XOF", {
    fee: 200,
    feeRevenue: { amount: 200, sourceCurrency: "XOF", treasuryCurrency: "CAD", amountInTreasuryCurrency: 0.45, conversionRateToTreasury: 0.00225 },
  }),
  ...over,
});

const okOrder = (over = {}) => ({
  outcome: "ok",
  found: true,
  object: { status: "succeeded", canonicalStatus: "completed", currency: "XOF", fee: 350, fields: { livemode: true }, ...over },
});

const cost = (over = {}) => ({
  state: "known",
  flow: "deposit",
  currency: "XOF",
  amount: 10000,
  fee: 350,
  marginCurrency: "CAD",
  rates: [{ currency: "CAD", rate: 1 }, { currency: "XOF", rate: 0.00225 }],
  ledgerId: "a",
  reference: "R",
  operationAt: new Date(NOW),
  livemode: true,
  ...over,
});

test("le coût lu est celui du prestataire ; tout le reste est « inconnu », avec sa raison", () => {
  const op = { currency: "XOF", amount: 10000 };
  assert.deepEqual(rules.readCost(op, okOrder()), { fee: 350, livemode: true });
  assert.deepEqual(rules.readCost(op, okOrder({ fee: 0 })), { fee: 0, livemode: true }, "zéro annoncé est un vrai zéro");

  const reasonOf = (retrieval) => rules.readCost(op, retrieval).reason;
  assert.equal(reasonOf(okOrder({ fee: null })), "fee_missing");
  assert.equal(reasonOf(okOrder({ fee: -5 })), "fee_invalid");
  assert.equal(reasonOf(okOrder({ fee: 10001 })), "fee_invalid");
  assert.equal(reasonOf(okOrder({ currency: "XAF" })), "currency_mismatch");
  assert.equal(reasonOf(okOrder({ canonicalStatus: "processing" })), "not_final");
  assert.equal(reasonOf({ outcome: "ok", found: false }), "not_found");
  assert.equal(reasonOf({ outcome: "ok", found: true, multiple: true, objects: [{}, {}] }), "multiple");
  assert.equal(reasonOf({ outcome: "uncertain" }), "unreadable");
  assert.equal(reasonOf(null), "unreadable");
});

test("une opération garde la jambe du prestataire et les taux figés à l'achat", () => {
  const deposit = rules.describeTransaction(depositTx());
  assert.equal(deposit.flow, "deposit");
  assert.equal(deposit.amount, 10000);
  assert.equal(deposit.marginCurrency, "CAD");
  assert.deepEqual(deposit.rates, [{ currency: "CAD", rate: 1 }, { currency: "XOF", rate: 0.00225 }]);

  const payout = rules.describeTransaction({
    ...depositTx(),
    flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
    amountTarget: "44000",
    currencyTarget: "XOF",
    pricingSnapshot: snapshot("CAD", "XOF", { marketRate: 440 }),
  });
  assert.equal(payout.kind, "payout");
  assert.equal(payout.amount, 44000);
  assert.deepEqual(payout.rates[1], { currency: "XOF", rate: 1 / 440 });

  assert.equal(rules.describeTransaction(depositTx({ amountSource: null, amount: null })), null, "montant illisible");
  assert.equal(rules.describeTransaction(depositTx({ confirmedAt: null })), null, "date illisible");
  assert.equal(rules.describeTransaction({ flow: "PAYNOVAL_INTERNAL_TRANSFER" }), null, "aucun prestataire");
});

test("marge = revenu du grand livre − coût, au taux figé", () => {
  const result = rules.marginOf(cost(), [{ currency: "CAD", amount: 0.45 }]);
  assert.equal(result.currency, "CAD");
  assert.ok(Math.abs(result.margin - (0.45 - 350 * 0.00225)) < 1e-9);

  assert.deepEqual(rules.marginOf(cost(), []), { state: "known", currency: "XOF", revenue: 0, cost: 350, margin: -350 }, "gratuit : la perte reste en XOF");
  assert.equal(rules.marginOf(cost({ rates: [] }), [{ currency: "CAD", amount: 1 }]).state, "unconverted", "aucun taux inventé");
  assert.equal(rules.marginOf(cost({ state: "unknown", fee: null }), [{ currency: "CAD", amount: 1 }]).state, "unknown");
});

test("rapport : un coût inconnu n'embellit pas la marge et les devises ne se mélangent pas", () => {
  const revenues = new Map([
    ["a", [{ currency: "CAD", amount: 2 }]],
    ["b", [{ currency: "CAD", amount: 100 }]],
    ["d", [{ currency: "CAD", amount: 0.1 }]],
  ]);
  const report = rules.buildMarginReport(
    [
      cost(),
      cost({ ledgerId: "b", state: "unknown", fee: null }),
      cost({ ledgerId: "c" }),
      cost({ ledgerId: "d", reference: "PERTE", livemode: false }),
    ],
    revenues
  );

  assert.deepEqual(report.counts, { known: 3, unknown: 1, unconverted: 0, test: 1 });
  const cad = report.totals.find((row) => row.currency === "CAD");
  assert.equal(cad.operations, 2);
  assert.equal(cad.revenue, 2.1, "les 100 CAD au coût inconnu n'y sont pas");
  assert.equal(cad.cost, 1.58);
  assert.equal(cad.margin, 0.53);
  assert.equal(cad.losing, 1);
  assert.equal(report.totals.find((row) => row.currency === "XOF").margin, -350);
  assert.deepEqual(report.charged, [{ flow: "deposit", currency: "XOF", operations: 3, volume: 30000, cost: 1050, ratePercent: 3.5 }]);
  assert.ok(report.losses.some((row) => row.reference === "PERTE"));
});

/* ── Relevé ─────────────────────────────────────────────────────────────── */

function fakeRegister({ operations = [], retrieve = async () => okOrder() } = {}) {
  const rows = [];
  let clock = NOW;
  const deps = {
    now: () => clock,
    lastOperationAt: async (flows) => rows.filter((row) => flows.includes(row.flow)).map((row) => row.operationAt).sort((a, b) => b - a)[0] || null,
    async *loadOperations(source, since) {
      deps.since = since;
      if (source === "transactions") yield { operations, unreadable: 0 };
    },
    knownIds: async (list) => new Set(rows.filter((row) => list.some((op) => op.operationId === row.operationId)).map((row) => row.operationId)),
    findDue: async (now, limit) => rows.filter((row) => row.state === "unknown" && row.nextAttemptAt <= new Date(now)).slice(0, limit),
    insert: async (row) => { rows.push({ _id: rows.length, ...row }); return true; },
    update: async (id, set) => { Object.assign(rows.find((row) => row._id === id && row.state === "unknown") || {}, set); return true; },
    retrieve,
  };
  return { deps, rows, wait: (ms) => { clock += ms; } };
}

const operationsOf = (count) => Array.from({ length: count }, (_, i) => rules.describeTransaction(depositTx({ reference: `D${i}` })));

test("chaque opération est relevée une fois, et une seule", async () => {
  const bench = fakeRegister({ operations: operationsOf(3) });
  assert.equal((await collectProviderCosts({ deps: bench.deps })).known, 3);
  assert.equal((await collectProviderCosts({ deps: bench.deps })).read, 0);
  assert.equal(bench.rows.length, 3);
  assert.equal(bench.rows[0].fee, 350);
});

test("prestataire en panne : coût inconnu, relu plus tard, puis connu", async () => {
  let up = false;
  const bench = fakeRegister({
    operations: operationsOf(1),
    retrieve: async () => { if (!up) throw new Error("réseau"); return okOrder(); },
  });

  await collectProviderCosts({ deps: bench.deps });
  assert.equal(bench.rows[0].state, "unknown");
  assert.equal(bench.rows[0].fee, undefined);
  assert.equal(bench.rows[0].unknownReason, "unreadable");

  up = true;
  await collectProviderCosts({ deps: bench.deps });
  assert.equal(bench.rows[0].state, "unknown", "pas avant l'heure");
  bench.wait(3600 * 1000 + 1);
  await collectProviderCosts({ deps: bench.deps });
  assert.equal(bench.rows[0].state, "known");
  assert.equal(bench.rows[0].attempts, 2);
});

test("un tour est borné, le suivant prend la suite", async () => {
  const bench = fakeRegister({ operations: operationsOf(5) });
  assert.equal((await collectProviderCosts({ deps: bench.deps, limit: 3 })).read, 3);
  assert.equal((await collectProviderCosts({ deps: bench.deps, limit: 3 })).read, 2);
});

test("le tour ne lève jamais et ne revient pas avant 15 minutes", async () => {
  let runs = 0;
  const run = (now, collect) => runProviderCostsOnce({ now, collect, lock: async (_name, fn) => fn() });
  assert.equal(await run(NOW, async () => { runs += 1; throw new Error("base"); }), null);
  await run(NOW + 60 * 1000, async () => { runs += 1; });
  assert.equal(runs, 1);
  await run(NOW + 16 * 60 * 1000, async () => { runs += 1; });
  assert.equal(runs, 2);
});

/* ── Registre ───────────────────────────────────────────────────────────── */

test("un coût connu ne se modifie pas et ne se supprime pas", async () => {
  const Cost = buildProviderCost(mongoose.createConnection());
  const immutable = { code: "PROVIDER_COST_IMMUTABLE" };
  await assert.rejects(Cost.updateOne({ _id: new mongoose.Types.ObjectId() }, { $set: { fee: 0 } }), immutable);
  await assert.rejects(Cost.updateOne({ state: "known" }, { $set: { fee: 0 } }), immutable);
  await assert.rejects(Cost.updateMany({ state: "unknown" }, { $set: { fee: 0 } }), immutable);
  await assert.rejects(Cost.findOneAndUpdate({}, { $set: { fee: 0 } }), immutable);
  await assert.rejects(Cost.deleteOne({}), immutable);
  await assert.rejects(Cost.deleteMany({}), immutable);
  const unique = Cost.schema.indexes().find(([, options]) => options.unique);
  assert.deepEqual(unique[0], { provider: 1, kind: 1, operationId: 1 });
});

/* ── Marge et solde ─────────────────────────────────────────────────────── */

const marginDeps = (over = {}) => ({
  now: () => NOW,
  countOperations: async () => 5,
  findCosts: async () => [cost(), cost({ ledgerId: "r" })],
  findRevenues: async () => [
    { transactionId: "a", direction: "CREDIT", amount: "2", currency: "CAD" },
    { transactionId: "r", direction: "CREDIT", amount: "2", currency: "CAD" },
    { transactionId: "r", direction: "DEBIT", amount: "2", currency: "CAD" },
  ],
  ...over,
});

test("un transfert remboursé garde son coût sans son revenu, et la couverture est dite", async () => {
  const report = await readProviderMargin({ window: "30d", deps: marginDeps() });
  assert.deepEqual(report.coverage, { operations: 5, known: 2, unknown: 0, unconverted: 0, test: 0, notRead: 3 });
  assert.equal(report.totals.find((row) => row.currency === "CAD").revenue, 2);
  assert.equal(report.totals.find((row) => row.currency === "XOF").margin, -350);
});

test("un revenu illisible arrête le rapport ; la période vient d'une liste close", async () => {
  await assert.rejects(readProviderMargin({ deps: marginDeps({ findRevenues: async () => [{ transactionId: "a", amount: "x", currency: "CAD" }] }) }), {
    code: "LEDGER_AMOUNT_UNREADABLE",
  });
  assert.equal(pickWindow("constructor"), "30d");
  assert.equal(pickWindow({ $gt: "" }), "30d");
  assert.equal(pickWindow("90d"), "90d");
});

test("solde : seuil signalé, illisible jamais rendu comme zéro", async () => {
  const read = (getBalance, env = ENV, waitingPayouts = async () => []) => {
    forgetBalance();
    return readProviderBalance({ env, deps: { now: () => NOW, getBalance, waitingPayouts } });
  };
  const answer = { outcome: "ok", data: { available: [{ currency: "XOF", amount: 400000 }] } };

  const low = await read(async () => answer, { ...ENV, MONERAILS_FLOAT_ALERT_XOF: "500000" });
  assert.deepEqual(low.balances, [{ currency: "XOF", available: 400000, threshold: 500000, low: true }]);
  assert.equal((await read(async () => answer)).balances[0].low, null, "sans seuil, on ne dit pas « suffisant »");

  for (const bad of [async () => ({ outcome: "ok", data: {} }), async () => ({ outcome: "uncertain" }), async () => { throw new Error("réseau"); }]) {
    const value = await read(bad);
    assert.equal(value.state, "unreadable");
    assert.deepEqual(value.balances, []);
  }
  assert.equal((await read(async () => answer, {})).state, "not_configured");
  assert.equal((await read(async () => answer, ENV, async () => { throw new Error("base"); })).waitingPayouts, null);
  forgetBalance();
});
