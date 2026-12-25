"use strict";

/**
 * Contrôle du montant AVANT l'envoi (2026-12-25) : refus net sans rien débiter
 * quand la borne est connue ; inconnue, l'opération continue et l'opérateur tranche.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { readOperatorLimits, operatorAmountRefusal, assertOperatorAmount } = require("../../src/services/limits/operatorAmountLimits");
const errorHandler = require("../../src/middleware/errorHandler");
const selector = require("../../src/providers/providerSelector");

const QUERY = { operation: "TRANSFER", operator: "wave", mode: "live", country: "CI", currency: "XOF" };
const depsWith = (lookup) => {
  const warnings = [];
  return { warnings, lookup, logger: { warn: (...args) => warnings.push(args) } };
};

test("dépôt : ce que le client paie ; retrait et transfert : ce que l'opérateur verse", async () => {
  const seen = [];
  const deps = depsWith(async (q) => (seen.push(q.direction), { min: 100, max: 5000 }));
  for (const operation of ["DEPOSIT", "WITHDRAW", "TRANSFER"]) await readOperatorLimits({ ...QUERY, operation }, deps);
  assert.deepEqual(seen, ["collection", "payout", "payout"]);
});

test("bornes comprises ; en dehors, refus 422 avec les montants exacts", async () => {
  const deps = depsWith(async () => ({ min: 100, max: 5000 }));
  await assertOperatorAmount({ ...QUERY, amount: 100 }, deps);
  await assertOperatorAmount({ ...QUERY, amount: 5000 }, deps);
  await assert.rejects(assertOperatorAmount({ ...QUERY, amount: 99 }, deps), (err) => {
    assert.equal(err.status, 422);
    assert.equal(err.code, "LIMIT_OPERATOR_MIN");
    assert.deepEqual(err.details, { currencyCode: "XOF", min: 100, max: 5000 });
    return true;
  });
  await assert.rejects(assertOperatorAmount({ ...QUERY, amount: 5001 }, deps), { code: "LIMIT_OPERATOR_MAX" });
});

test("inconnu ou panne ⇒ l'opération continue, et la panne est journalisée", async () => {
  await assertOperatorAmount({ ...QUERY, amount: 1 }, depsWith(async () => null));
  const failing = depsWith(async () => {
    throw new Error("panne");
  });
  await assertOperatorAmount({ ...QUERY, amount: 1 }, failing);
  assert.match(failing.warnings[0][0], /CONSÉQUENCE/);
  assert.equal(operatorAmountRefusal({ limits: { currency: "XOF", min: 100, max: null }, amount: 1e9 }), null);
});

test("le refus arrive à l'app avec son code et ses montants, sans nom de prestataire", async () => {
  const err = await assertOperatorAmount({ ...QUERY, amount: 1 }, depsWith(async () => ({ min: 100, max: null }))).catch((e) => e);
  const sent = {};
  const res = { headersSent: false, status: (code) => ((sent.status = code), res), json: (body) => ((sent.body = body), res) };
  errorHandler(err, { headers: {}, method: "POST", originalUrl: "/" }, res, () => {});
  assert.equal(sent.status, 422);
  assert.equal(sent.body.code, "LIMIT_OPERATOR_MIN");
  assert.deepEqual(sent.body.details, { currencyCode: "XOF", min: 100, max: null });
  assert.doesNotMatch(JSON.stringify(sent.body), /monerails/i);
});

test("simulation : aucune borne, aucun appel réel", async () => {
  assert.equal(await selector.amountLimits({ ...QUERY, mode: "sandbox", rail: "mobilemoney", provider: "wave", direction: "payout" }), null);
});

/** Place du contrôle : après le prix, avant toute écriture — sinon le refus arriverait trop tard. */
test("initiation et cagnotte : contrôlé après le prix et avant toute écriture", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "../..", rel), "utf8");
  const src = read("src/services/transactions/handlers/initiateExternalTransactions.js");
  const cut = src.indexOf("async function initiateInboundExternal(");
  for (const [part, amount] of [[src.slice(0, cut), "amountTargetStd"], [src.slice(cut), "amountSourceStd"]]) {
    const at = part.indexOf("await assertOperatorAmount({");
    assert.ok(at > part.indexOf("const pricingCtx = await buildPricingContext({"));
    assert.ok(at < part.indexOf("await Transaction.create("));
    assert.match(part.slice(at, at + 420), new RegExp(`amount: pricingCtx\\.${amount},`));
  }
  const collection = read("src/services/collections/collectionService.js");
  assert.ok(collection.indexOf("operatorAmountRefusal({ limits, amount })") < collection.indexOf("intent = await Model.create(doc)"));
});
