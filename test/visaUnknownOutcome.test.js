"use strict";

/** Carte : une coupure réseau n'est pas un refus (2026-12-24) — l'ordre est peut-être payé. */

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

process.env.VISA_DIRECT_BASE_URL = "https://visa.invalid";
process.env.VISA_DIRECT_MOCK = "false";
const adapter = require("../src/providers/card/visaDirectAdapter");

const payoutWith = async (error) => {
  const original = axios.post;
  axios.post = async () => {
    throw error;
  };
  try {
    return await adapter.payout({ amount: 10, currency: "CAD", reference: "PNV-1" });
  } finally {
    axios.post = original;
  }
};

test("délai dépassé, coupure ou 5xx : issue INCONNUE, jamais un échec", async () => {
  for (const error of [
    Object.assign(new Error("timeout"), { code: "ECONNABORTED" }),
    Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    Object.assign(new Error("502"), { response: { status: 502, data: {} } }),
  ]) {
    const out = await payoutWith(error);
    assert.equal(out.ok, true);
    assert.equal(out.uncertain, true);
    assert.equal(out.providerReference, null, "aucune référence inventée");
  }
});

test("refus 4xx : un vrai échec, les fonds peuvent être rendus", async () => {
  const out = await payoutWith(Object.assign(new Error("400"), { response: { status: 400, data: { code: "BAD_CARD" } } }));
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, "BAD_CARD");
});
