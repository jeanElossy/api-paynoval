"use strict";

/** CODE SMS : vingt essais simultanés n'en valent pas vingt (2026-12-24, point C3). */
const test = require("node:test");
const assert = require("node:assert/strict");

const stub = (rel, exports) => {
  const path = require.resolve(rel);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

require("../src/config/db").getTxConn = () => ({});
const doc = { _id: "d1", failedCheckCount: 0, status: "pending", blockedUntil: null };
const apply = (u) => {
  Object.assign(doc, u.$set || {});
  for (const [k, v] of Object.entries(u.$inc || {})) doc[k] += v;
};
stub("../src/models/TrustedDepositNumber", () => ({
  findOne: async () => ({ ...doc }),
  findOneAndUpdate: async (filter, update) => {
    if (doc.failedCheckCount >= filter.failedCheckCount.$not.$gte) return null;
    apply(update);
    return { ...doc };
  },
  updateOne: async (_f, update) => apply(update),
}));

let presented = 0;
let answer = async () => ({ approved: false });
stub("../src/services/notifications/phoneOtpClient", {
  envoyerCode: async () => {},
  verifierCode: async () => {
    presented += 1;
    await new Promise((r) => setTimeout(r, 5));
    return answer();
  },
});

const { verify } = require("../src/controllers/depositPhoneVerification.controller");

const attempt = async () => {
  const res = {
    statusCode: 200,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  await verify({ user: { _id: "u1" }, body: { phoneNumber: "+2250700000000", code: "123456" } }, res);
  return res;
};
const reset = () => {
  presented = 0;
  Object.assign(doc, { failedCheckCount: 0, status: "pending", blockedUntil: null });
};

test("vingt codes envoyés en même temps : cinq seulement sont présentés", async () => {
  reset();
  const results = await Promise.all(Array.from({ length: 20 }, attempt));
  assert.equal(presented, 5);
  assert.equal(doc.status, "blocked");
  assert.ok(results.every((r) => r.statusCode === 401 || r.statusCode === 429));
});

test("une panne du fournisseur rend l'essai", async () => {
  reset();
  answer = async () => {
    throw Object.assign(new Error("panne"), { statut: 503 });
  };
  assert.equal((await attempt()).statusCode, 503);
  assert.equal(doc.failedCheckCount, 0);
});

test("le bon code remet le compteur à zéro", async () => {
  reset();
  doc.failedCheckCount = 3;
  answer = async () => ({ approved: true });
  assert.equal((await attempt()).statusCode, 200);
  assert.equal(doc.failedCheckCount, 0);
  assert.equal(doc.status, "trusted");
});
