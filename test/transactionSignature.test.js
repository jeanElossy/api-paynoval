"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const {
  bodyDigest,
  buildCodeSignedMessage,
  buildSignedMessage,
  decideSignature,
  paymentDigest,
  scaPayload,
  stableStringify,
} = require("../src/services/security/transactionSignature");

// Shared with payNoval-master/utils/deviceSigning.test.js — must match byte for byte.
const VECTOR = {
  amount: "1500.50",
  funds: "paynoval",
  destination: "paynoval",
  toEmail: "zoé@example.com",
  quoteId: "q_1",
  phoneNumber: "",
  pricingId: null,
  recipientInfo: { z: 1, a: [true, null, '<"\\n>'] },
  note: "not signed",
  action: "send",
};
const VECTOR_CANONICAL =
  '{"amount":1500.5,"destination":"paynoval","funds":"paynoval","quoteId":"q_1","recipientInfo":{"a":[true,null,"<\\"\\\\n>"],"z":1},"toEmail":"zoé@example.com"}';
const VECTOR_DIGEST = "15cc2b46db618968a2f6d56c4d66f2bb4971043bd1ab4df8e68cd57785169e4b";

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const spki = { publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"), format: "spki" };
const pkcs1 = { publicKey: publicKey.export({ type: "pkcs1", format: "der" }).toString("base64"), format: "pkcs1" };

const NOW = 1_800_000_000_000;
const base = { userId: "u1", deviceId: "d1", idempotencyKey: "idem-12345678", body: { amount: 10 }, timestamp: NOW };
const sign = (message) => crypto.sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64");

test("canonical SCA payload digest matches the mobile vector", () => {
  assert.equal(stableStringify(scaPayload(VECTOR)), VECTOR_CANONICAL);
  assert.equal(bodyDigest(VECTOR), VECTOR_DIGEST);
  assert.equal(stableStringify({ b: 1, a: undefined }), '{"b":1}');
});

test("the digest survives the gateway normalisation, not a change of payee or amount", () => {
  // What the gateway forwards: Joi-converted amount, stripped extras, added fields.
  const forwarded = { ...VECTOR, amount: 1500.5, note: undefined, provider: "paynoval", method: "INTERNAL" };
  assert.equal(bodyDigest(forwarded), VECTOR_DIGEST);

  assert.notEqual(bodyDigest({ ...VECTOR, toEmail: "mallory@example.com" }), VECTOR_DIGEST);
  assert.notEqual(bodyDigest({ ...VECTOR, amount: "1500.51" }), VECTOR_DIGEST);
  assert.notEqual(bodyDigest({ ...VECTOR, quoteId: "q_2" }), VECTOR_DIGEST);
  assert.notEqual(bodyDigest({ ...VECTOR, recipientInfo: { ...VECTOR.recipientInfo, z: 2 } }), VECTOR_DIGEST);
});

test("a valid signature passes, with SPKI (Android) and PKCS#1 (iOS) keys", () => {
  const message = buildSignedMessage(base);
  for (const key of [spki, pkcs1]) {
    const v = decideSignature({ deviceSigningKey: key, userHasBoundDevice: true, signature: sign(message), timestamp: NOW, message, now: NOW });
    assert.equal(v.ok, true);
    assert.equal(v.level, "device_signature");
  }
});

test("a signature over another body is refused", () => {
  const signed = sign(buildSignedMessage(base));
  const tampered = buildSignedMessage({ ...base, body: { amount: 10000 } });
  const v = decideSignature({ deviceSigningKey: spki, userHasBoundDevice: true, signature: signed, timestamp: NOW, message: tampered, now: NOW });
  assert.deepEqual([v.ok, v.code], [false, "SCA_INVALID"]);
});

test("a stale signature is refused", () => {
  const message = buildSignedMessage(base);
  const v = decideSignature({ deviceSigningKey: spki, userHasBoundDevice: true, signature: sign(message), timestamp: NOW, message, now: NOW + 6 * 60 * 1000 });
  assert.equal(v.code, "SCA_EXPIRED");
});

test("a bound device must sign; an unbound device of a bound account is refused", () => {
  assert.equal(decideSignature({ deviceSigningKey: spki, userHasBoundDevice: true, message: "m" }).code, "SCA_REQUIRED");
  assert.equal(decideSignature({ deviceSigningKey: null, userHasBoundDevice: true, message: "m" }).code, "SCA_DEVICE_NOT_BOUND");
  assert.equal(decideSignature({ deviceSigningKey: { publicKey: "x", revokedAt: new Date() }, userHasBoundDevice: false, message: "m" }).code, "SCA_NONE");
});

test("⚠️ un appareil lié puis bloqué garde la signature obligatoire pour tout le compte", async () => {
  const { requireTransactionSignature } = require("../src/middleware/requireTransactionSignature");
  const devices = [{ user: "u1", status: "blocked", signingKey: { publicKey: "AAAA", revokedAt: null } }];

  // Même lecture qu'en base : chaque condition posée par le garde est appliquée.
  const Device = {
    exists: async (filter) =>
      devices.some(
        (d) =>
          d.user === filter.user &&
          (filter.status === undefined || d.status !== filter.status.$ne) &&
          typeof d.signingKey.publicKey === "string" &&
          d.signingKey.revokedAt === filter["signingKey.revokedAt"]
      ),
  };
  const run = (user) =>
    new Promise((resolve) =>
      requireTransactionSignature({ Device })({ user: { _id: user }, device: null, headers: {}, body: { amount: 10 } }, {}, resolve)
    );

  assert.equal((await run("u1"))?.code, "SCA_DEVICE_NOT_BOUND");
  assert.equal(await run("u2"), undefined);
});

test("the check runs before idempotency on /initiate", () => {
  const routes = fs.readFileSync(path.join(__dirname, "..", "src", "routes", "transactionsRoutes.js"), "utf8");
  const start = routes.indexOf('router.post(\n  "/initiate"');
  assert.ok(start > -1);
  const block = routes.slice(start, start + 400);
  assert.ok(block.indexOf("requireTransactionSignature()") > -1);
  assert.ok(block.indexOf("requireTransactionSignature()") < block.indexOf("idempotency()"));
});

/* ── Un seul geste : le code PayNoval à la place de la biométrie (2026-12-27) ── */

const USER = "64b0c0c0c0c0c0c0c0c0c0c0";
const PHONE = "64b0c0c0c0c0c0c0c0c0c0c1";
// Partagés avec payNoval-master/utils/deviceSigning.test.js — identiques octet pour octet.
const CODE_PAYMENT = { userId: USER, deviceId: PHONE, body: { ...VECTOR, pricingId: "p_1" } };
const CODE_VECTOR_DIGEST = "e7e2f2e9fcf85ba2e1a78fec39aaac2b9c97f8330270dc80dc7de988b707d5a8";
const CODE_VECTOR_SIGNATURE = "yQV9/Pggp45EqzllcUn3JqulZwHbvJJUWqePLCIVAJfdv+hUaP9L7kDRs3o1U1QUri5dhSQODt9eGw7j7ojFAw==";
const CODE_VECTOR_PUBLIC = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=";

const ed = crypto.generateKeyPairSync("ed25519");
const edPublic = Buffer.from(ed.publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
const { requireTransactionSignature } = require("../src/middleware/requireTransactionSignature");

/** Le vrai garde de /initiate, devant un téléphone lié et un code déjà saisi. */
async function initiateWithCode(over = {}) {
  const o = {
    signedBody: CODE_PAYMENT.body,
    sentBody: CODE_PAYMENT.body,
    codeFor: CODE_PAYMENT.body,
    codeAgeMs: 1000,
    signedAgoMs: 0,
    key: "idem-12345678",
    sentKey: "idem-12345678",
    kind: "code",
    privateKey: ed.privateKey,
    signingKey: { ...spki, codePublicKey: edPublic, revokedAt: null },
    ...over,
  };
  const timestamp = String(Date.now() - o.signedAgoMs);
  const message = buildCodeSignedMessage({ ...CODE_PAYMENT, body: o.signedBody, idempotencyKey: o.key, timestamp });
  const reads = [];
  const Device = {
    exists: async () => true,
    findOne: (query) => {
      reads.push(query);
      const doc = {
        paymentCodeAt: o.codeAgeMs === null ? null : new Date(Date.now() - o.codeAgeMs),
        paymentCodeDigest: o.codeFor && paymentDigest({ ...CODE_PAYMENT, body: o.codeFor }),
      };
      return { select: () => ({ lean: async () => doc }) };
    },
  };
  const req = {
    user: { _id: USER },
    device: { _id: PHONE, signingKey: o.signingKey },
    headers: {
      "idempotency-key": o.sentKey,
      "x-paynoval-signature": crypto.sign(null, Buffer.from(message), o.privateKey).toString("base64"),
      "x-paynoval-signature-ts": timestamp,
      ...(o.kind ? { "x-paynoval-signature-kind": o.kind } : {}),
    },
    body: o.sentBody,
  };
  const error = await new Promise((resolve) => requireTransactionSignature({ Device })(req, {}, resolve));
  return { code: error ? error.code : "OK", status: error?.status, sca: req.sca, reads };
}

test("⚠️ le code seul suffit quand CE téléphone signe CE paiement", async () => {
  const { code, sca, reads } = await initiateWithCode();
  assert.equal(code, "OK");
  assert.equal(sca.level, "device_key_and_code");
  assert.equal(sca.paymentDigest, paymentDigest(CODE_PAYMENT));
  assert.deepEqual(reads[0], { _id: PHONE, user: USER });
});

test("⚠️ le code ne confirme ni un autre montant, ni un autre destinataire, ni un code périmé ou absent", async () => {
  const other = (field) => ({ ...CODE_PAYMENT.body, ...field });
  for (const codeFor of [other({ amount: 9000 }), other({ toEmail: "mallory@example.com" }), other({ pricingId: "p_2" }), null]) {
    assert.deepEqual([(await initiateWithCode({ codeFor })).code, (await initiateWithCode({ codeFor })).status], ["PAYMENT_CODE_REQUIRED", 428]);
  }
  assert.equal((await initiateWithCode({ codeAgeMs: 6 * 60 * 1000 })).code, "PAYMENT_CODE_REQUIRED");
  assert.equal((await initiateWithCode({ codeAgeMs: null })).code, "PAYMENT_CODE_REQUIRED");
});

test("⚠️ le code sans la signature du téléphone ne vaut rien", async () => {
  const thief = crypto.generateKeyPairSync("ed25519").privateKey;
  const changed = { ...CODE_PAYMENT.body, amount: 9000 };
  assert.equal((await initiateWithCode({ privateKey: thief })).code, "SCA_INVALID");
  // Le corps change après la signature, même si le code vaut pour le nouveau corps.
  assert.equal((await initiateWithCode({ sentBody: changed, codeFor: changed })).code, "SCA_INVALID");
  assert.equal((await initiateWithCode({ sentKey: "idem-87654321" })).code, "SCA_INVALID");
  assert.equal((await initiateWithCode({ signedAgoMs: 6 * 60 * 1000 })).code, "SCA_EXPIRED");
  // Sans l'en-tête, c'est une signature biométrique qui est attendue : aucun repli.
  assert.equal((await initiateWithCode({ kind: null })).code, "SCA_INVALID");
});

test("⚠️ clé retirée, ou téléphone lié avant cette version : la biométrie reste exigée", async () => {
  const revoked = { ...spki, codePublicKey: edPublic, revokedAt: new Date() };
  assert.equal((await initiateWithCode({ signingKey: revoked })).code, "SCA_REQUIRED");
  assert.equal((await initiateWithCode({ signingKey: { ...spki, revokedAt: null } })).code, "SCA_REQUIRED");
  assert.equal((await initiateWithCode({ signingKey: null })).code, "SCA_REQUIRED");
});

test("⚠️ sans prix bloqué, rien n'empêcherait un second paiement avec le même code : refus", async () => {
  const { pricingId, quoteId, ...body } = CODE_PAYMENT.body;
  assert.equal((await initiateWithCode({ signedBody: body, sentBody: body, codeFor: body })).code, "SCA_INVALID");
});

test("empreinte et signature du mode code : identiques à celles de l'app", () => {
  assert.equal(paymentDigest(CODE_PAYMENT), CODE_VECTOR_DIGEST);
  const message = buildCodeSignedMessage({ ...CODE_PAYMENT, idempotencyKey: "idem-12345678", timestamp: NOW });
  const key = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(CODE_VECTOR_PUBLIC, "base64").toString("base64url") }, format: "jwk" });
  assert.equal(crypto.verify(null, Buffer.from(message), key, Buffer.from(CODE_VECTOR_SIGNATURE, "base64")), true);
});

test("les deux sorties d'argent signées donnent au contrôle du code l'empreinte de CE paiement", () => {
  for (const file of ["initiateInternal.js", "initiateExternalTransactions.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "services", "transactions", "handlers", file), "utf8");
    assert.match(src, /assertPaymentCode\(\{[^}]*digest: req\.sca\?\.paymentDigest \|\| null/, file);
  }
});
