"use strict";

/** UN REVENU GARDE SA DEVISE (2026-12-24, point F2) et un taux aberrant est refusé (F3). */
const test = require("node:test");
const assert = require("node:assert/strict");

const { normalizePricingSnapshot } = require("../src/services/pricingSnapshotNormalizer");
const { implausibleRate } = require("../src/services/pricing/exchangeRateService");

const snapshot = (feeRevenue) => ({
  request: { fromCurrency: "XOF", toCurrency: "EUR" },
  result: { grossFrom: 100000, fee: 1500, netFrom: 98500, netTo: 150, appliedRate: 0.0015, feeRevenue, fxRevenue: {} },
});

test("1 500 F CFA de frais non convertis n'entrent pas comme 1 500 dollars", () => {
  const { feeRevenue } = normalizePricingSnapshot(
    snapshot({ sourceCurrency: "XOF", amount: 1500, adminCurrency: "XOF", amountCAD: 1500, conversionRateToCAD: 1 })
  ).result;
  assert.equal(feeRevenue.treasuryCurrency, "XOF");
  assert.equal(feeRevenue.amountInTreasuryCurrency, 1500);
});

test("la devise de trésorerie survit à l'enregistrement du devis", () => {
  const { schema } = (() => {
    const mongoose = require("mongoose");
    const exported = require("../src/models/pricing/PricingQuote");
    const model = typeof exported === "function" && !exported.schema ? exported(mongoose.createConnection()) : exported;
    return model;
  })();
  for (const line of ["feeRevenue", "fxRevenue"]) {
    for (const field of ["treasuryCurrency", "amountInTreasuryCurrency", "conversionRateToTreasury"]) {
      assert.ok(schema.path(`result.${line}.${field}`), `result.${line}.${field} serait écarté à l'écriture`);
    }
  }
});

test("un taux invraisemblable est écarté", () => {
  const now = Date.now();
  assert.match(implausibleRate({ rate: 65.6, peg: 655.957 }), /parité fixe/);
  assert.equal(implausibleRate({ rate: 656.4, peg: 655.957 }), null);

  assert.match(implausibleRate({ rate: 1.36 * 1.3, reference: 1.36, referenceAt: now - 1000, now }), /saut/);
  assert.equal(implausibleRate({ rate: 1.39, reference: 1.36, referenceAt: now - 1000, now }), null);

  // Référence absente ou trop vieille : rien à comparer, la fraîcheur décide.
  assert.equal(implausibleRate({ rate: 1.36, now }), null);
  assert.equal(implausibleRate({ rate: 2.7, reference: 1.36, referenceAt: now - 8 * 864e5, now }), null);
});
