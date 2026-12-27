"use strict";

/** Code PayNoval au paiement, exigé par le serveur (`services/security/paymentCode.js`). */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  CODE_THRESHOLDS,
  CODE_TTL_MS,
  FALLBACK_THRESHOLD,
  assertPaymentCode,
  paymentCodeReason,
  paymentCodeStartupLine,
} = require("../src/services/security/paymentCode");
const { hasPaidReceiver } = require("../src/services/security/knownPayee");

const NOW = Date.parse("2026-12-24T12:00:00Z");
const ago = (ms) => new Date(NOW - ms);
const MIN = 60 * 1000;
const sent = (amount, at, extra = {}) => ({
  _id: `t${amount}-${at.getTime()}`,
  flow: "PAYNOVAL_INTERNAL_TRANSFER",
  operationType: "TRANSFER",
  status: "pending",
  amountSource: amount,
  currencySource: "CAD",
  createdAt: at,
  ...extra,
});
const reason = (over) =>
  paymentCodeReason({ codeAt: null, knownPayee: true, rows: [], amount: 10, currency: "CAD", now: NOW, ...over });

describe("quand le code est exigé", () => {
  it("⚠️ bénéficiaire nouveau : toujours, même pour un petit montant", () => {
    assert.equal(reason({ knownPayee: false }), "newPayee");
    assert.equal(reason({ knownPayee: undefined }), "newPayee");
  });

  it("⚠️ le montant est CUMULÉ depuis le dernier code : dix petits envois comptent comme un grand", () => {
    assert.equal(reason({ amount: 100 }), null);
    assert.equal(reason({ amount: 100.01 }), "amount");
    const rows = [sent(40, ago(50 * MIN)), sent(40, ago(40 * MIN))];
    assert.equal(reason({ rows, amount: 20 }), null);
    assert.equal(reason({ rows, amount: 21 }), "amount");
  });

  it("un code frais couvre UN paiement, quel que soit le bénéficiaire", () => {
    const codeAt = ago(MIN);
    assert.equal(reason({ codeAt, knownPayee: false, amount: 5000 }), null);
    assert.equal(reason({ codeAt, knownPayee: false, rows: [sent(5000, ago(MIN / 2))] }), "newPayee");
  });

  it("un paiement fait juste AVANT le code ne l'use pas", () => {
    assert.equal(reason({ codeAt: ago(MIN), knownPayee: false, rows: [sent(500, ago(MIN + 2000))] }), null);
  });

  it("un code périmé, ou daté du futur, ne couvre rien", () => {
    assert.equal(reason({ codeAt: ago(CODE_TTL_MS + 1000), knownPayee: false }), "newPayee");
    assert.equal(reason({ codeAt: ago(-10 * MIN), knownPayee: false }), "newPayee");
  });

  it("le paiement confirmé par le code ne compte pas dans le cumul ; un code resté inutilisé ne double pas le seuil", () => {
    const codeAt = ago(60 * MIN);
    assert.equal(reason({ codeAt, rows: [sent(5000, ago(59 * MIN))], amount: 100 }), null);
    assert.equal(reason({ codeAt, rows: [sent(90, ago(30 * MIN))], amount: 20 }), "amount");
  });

  it("un envoi échoué ou un dépôt ne compte pas ; une autre devise non plus", () => {
    const rows = [
      sent(500, ago(MIN), { status: "failed" }),
      sent(500, ago(MIN), { flow: "MOBILEMONEY_TO_PAYNOVAL", operationType: "DEPOSIT" }),
      sent(500, ago(MIN), { currencySource: "XOF" }),
    ];
    assert.equal(reason({ rows, amount: 100 }), null);
  });

  it("montant ou devise illisibles : code exigé ; devise non listée : seuil prudent", () => {
    for (const amount of [null, NaN, 0, -5, "x"]) assert.equal(reason({ amount }), "amount");
    assert.equal(reason({ currency: "" }), "amount");
    assert.equal(reason({ currency: "GBP", amount: FALLBACK_THRESHOLD }), null);
    assert.equal(reason({ currency: "GBP", amount: FALLBACK_THRESHOLD + 1 }), "amount");
  });
});

describe("la garde", () => {
  const USER = "64b0c0c0c0c0c0c0c0c0c0c0";
  const DEVICE = "64b0c0c0c0c0c0c0c0c0c0c1";
  const chain = (value) => {
    const q = { select: () => q, session: () => q, lean: async () => value };
    return q;
  };
  const deps = ({ codeAt = null, codeDigest, rows = [], seen = {} } = {}) => ({
    Device: { findOne: (query) => ((seen.device = query), chain(codeAt ? { paymentCodeAt: codeAt, paymentCodeDigest: codeDigest } : null)) },
    Transaction: { find: () => chain(rows), exists: async (q) => ((seen.exists = q), seen.already === true ? { _id: "x" } : null) },
    CagnotteSettlement: { find: () => chain([]) },
  });
  const call = (input, options) =>
    assertPaymentCode(
      { userId: USER, deviceId: DEVICE, knownPayee: false, amount: 10, currency: "CAD", ...input },
      { env: { PAYMENT_CODE_ENFORCED: "true" }, now: () => NOW, ...options }
    );

  it("refuse en 428 PAYMENT_CODE_REQUIRED, jamais 409 (issue incertaine pour l'app)", async () => {
    await assert.rejects(call({}, { deps: deps() }), (e) => e.status === 428 && e.code === "PAYMENT_CODE_REQUIRED");
  });

  it("l'appareil lu est celui du COMPTE ; un identifiant illisible ne lit rien et refuse", async () => {
    const seen = {};
    await call({}, { deps: deps({ codeAt: ago(MIN), seen }) });
    assert.deepEqual(seen.device, { _id: DEVICE, user: USER });
    await assert.rejects(call({ deviceId: { $ne: null } }, { deps: deps({ codeAt: ago(MIN) }) }), /code PayNoval/);
  });

  it("⚠️ un code donné pour UN paiement précis n'en confirme aucun autre", async () => {
    const named = (digest) => call({ digest }, { deps: deps({ codeAt: ago(MIN), codeDigest: "a".repeat(64) }) });
    await named("a".repeat(64));
    for (const digest of ["b".repeat(64), null, undefined]) await assert.rejects(named(digest), (e) => e.code === "PAYMENT_CODE_REQUIRED");
    // Code saisi sans nommer de paiement (app d'avant le 2026-12-27, cagnotte) : inchangé.
    await call({ digest: "b".repeat(64) }, { deps: deps({ codeAt: ago(MIN) }) });
  });

  it("l'opération en cours, déjà écrite, n'use pas son propre code", async () => {
    const own = { ...sent(10, ago(1000)), _id: "moi" };
    await call({ transactionId: "moi" }, { deps: deps({ codeAt: ago(MIN), rows: [own] }) });
    await assert.rejects(call({}, { deps: deps({ codeAt: ago(MIN), rows: [own] }) }));
  });

  it("⚠️ rejeu d'un paiement DÉJÀ créé : jamais ce refus, l'app en ferait un second", async () => {
    const seen = { already: true };
    await call({ idempotencyKey: "cle-1" }, { deps: deps({ seen }) });
    assert.deepEqual(seen.exists, { sender: USER, idempotencyKey: "cle-1" });
    // Transaction écrite (transactionId connu) : l'index unique a déjà tranché, le code reste exigé.
    await assert.rejects(call({ idempotencyKey: "cle-1", transactionId: "t1" }, { deps: deps({ seen }) }));
  });

  it("une base illisible remonte : rien ne part", async () => {
    const broken = deps();
    broken.Device.findOne = () => { throw new Error("base coupée"); };
    await assert.rejects(call({}, { deps: broken }), /base coupée/);
  });

  it("éteinte par défaut, et le démarrage dit la conséquence", async () => {
    await call({}, { env: {}, deps: null });
    await call({}, { env: { PAYMENT_CODE_ENFORCED: "1" }, deps: null });
    assert.match(paymentCodeStartupLine({}), /⚠️.*CONSÉQUENCE/);
    assert.match(paymentCodeStartupLine({ PAYMENT_CODE_ENFORCED: "true" }), /^✅/);
  });

  it("déjà payé : un envoi échoué ne rend pas un bénéficiaire connu", async () => {
    let query;
    const Transaction = { exists: async (q) => ((query = q), null) };
    assert.equal(await hasPaidReceiver({ Transaction, senderId: USER, receiverId: DEVICE }), false);
    assert.ok(query.status.$nin.includes("failed") && query.status.$nin.includes("cancelled"));
    assert.equal(await hasPaidReceiver({ Transaction, senderId: USER, receiverId: null }), false);
  });
});

describe("⚠️ aucun chemin de sortie n'y échappe", () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

  for (const file of ["initiateInternal", "initiateExternalTransactions"]) {
    it(`${file} : après la réservation, dans la même transaction Mongo`, () => {
      const src = read(`src/services/transactions/handlers/${file}.js`);
      assert.match(src, /if \(txSession\) \{\s*await assertWithinLimits\(tx\._id\);\s*await assertCode\(tx\._id\);\s*\}/);
      assert.match(src, /if \(!txSession\) \{\s*await assertWithinLimits\(\);\s*await assertCode\(\);\s*\}/);
      assert.match(src, /deviceId: req\.device\?\._id/);
      assert.match(src, /idempotencyKey: resolvePersistedIdempotencyKey\(req, body\),/);
      // Le devis redevient utilisable APRÈS l'annulation : la demande confirmée a une autre clé.
      assert.match(src, /safeAbort\(session\);\s*await reopenRefusedQuote\(\{ err, req \}\);\s*next\(err\);/);
    });
  }

  it("participation à une cagnotte : seules les exemptions nommées passent", () => {
    const src = read("src/controllers/cagnotteSettlementController.js");
    assert.match(src, /!PAYMENT_CODE_EXEMPTIONS\.includes\(req\.body\?\.paymentCode\?\.exempt\)/);
  });

  it("mêmes seuils que l'app", (t) => {
    const mobile = path.join(__dirname, "../../payNoval-master/utils/stepUpPolicy.js");
    if (!fs.existsSync(mobile)) return t.skip("dépôt mobile absent");
    const src = fs.readFileSync(mobile, "utf8");
    for (const [iso, value] of Object.entries(CODE_THRESHOLDS)) assert.match(src, new RegExp(`${iso}: ${value},`));
    assert.match(src, new RegExp(`FALLBACK_THRESHOLD = ${FALLBACK_THRESHOLD};`));
    return undefined;
  });
});
