"use strict";

/**
 * Plafond d'un nouveau téléphone (2026-12-23) : pendant 24 h, le TOTAL qui sort
 * du compte est réduit. Et tous les plafonds se revérifient à la réservation : la
 * preuve sur une vraie base est dans `test-concurrency/limits.concurrency.test.js`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createLimitService } = require("../../src/services/limits/limitService");
const { DEFAULT_LIMITS } = require("../../src/services/limits/limitCatalog");
const { describeLimitRefusal } = require("../../src/services/limits/limitPolicy");
const { newPhoneCap, outgoingSince, readNewPhone } = require("../../src/services/limits/newPhoneLimit");

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const HOUR = 3600e3;
const ago = (hours) => new Date(NOW - hours * HOUR);

let seq = 0;
const sent = (amount, { hours = 1, flow = "PAYNOVAL_INTERNAL_TRANSFER", type = "TRANSFER", status = "pending", currency = "XOF" } = {}) => ({
  _id: `tx${(seq += 1)}`,
  flow,
  operationType: type,
  status,
  amountSource: amount,
  currencySource: currency,
  createdAt: ago(hours),
});

/** Ce que le backend écrit : début du cumul, fin 24 h après la dernière connexion. */
const period = (since) => ({
  newPhoneSince: since,
  newPhoneUntil: since === null ? null : new Date(since.getTime() + 24 * HOUR),
});

/** Requête Mongoose minimale : note la session demandée. */
const collection = (read, sessions = []) => ({
  find: (filter) => {
    const query = {
      select: () => query,
      session: (s) => {
        sessions.push(s);
        return query;
      },
      lean: async () => read(filter),
    };
    return query;
  },
});

function service({ since = ago(2), rows = [], participations = null, sessions = [], account } = {}) {
  return createLimitService({
    now: () => NOW,
    loadAccount: async () => (account === undefined ? { limits: null, ...period(since) } : account),
    policyService: { getActivePolicy: async () => ({ limits: DEFAULT_LIMITS, version: 0, source: "default" }) },
    models: {
      Transaction: collection(() => rows, sessions),
      CagnotteSettlement: participations && collection(() => participations, sessions),
    },
  });
}
const transfer = (amount, over = {}) => ({ userId: "u1", operation: "TRANSFER", rail: "paynoval", currency: "XOF", amount, ...over });

test("le plafond suit la politique : 10 % du plus petit plafond 24 h de sortie", () => {
  assert.equal(newPhoneCap(DEFAULT_LIMITS, "XOF"), 200_000);
  assert.equal(newPhoneCap(DEFAULT_LIMITS, "CAD"), 200);
  assert.throws(() => newPhoneCap(DEFAULT_LIMITS, "ZZZ"), (e) => e.code === "LIMIT_UNDEFINED");
});

test("la période s'arrête à l'heure écrite ; une date manquante ou illisible arrête l'opération", () => {
  assert.equal(readNewPhone(null, NOW), null);
  assert.equal(readNewPhone(period(null), NOW), null);
  assert.equal(readNewPhone(period(ago(24)), NOW), null);
  assert.equal(readNewPhone({ newPhoneSince: ago(30), newPhoneUntil: new Date(NOW + 1) }, NOW).until.getTime(), NOW + 1);
  const good = period(ago(1));
  for (const bad of [undefined, null, "hier", new Date(NaN), {}, true, 12]) {
    for (const field of ["newPhoneSince", "newPhoneUntil"]) {
      assert.throws(() => readNewPhone({ ...good, [field]: bad }, NOW), (e) => e.code === "LIMIT_ACCOUNT_UNREADABLE", `${field} ${bad}`);
    }
  }
});

test("période prolongée par une reconnexion : le cumul garde son début, rien ne se recharge", async () => {
  const account = { limits: null, newPhoneSince: ago(20), newPhoneUntil: new Date(NOW + 23 * HOUR) };
  const s = service({ account, rows: [sent(190_000, { hours: 19 })] });
  assert.equal((await s.checkLimit(transfer(10_000))).allowed, true);
  const refused = await s.checkLimit(transfer(10_001));
  assert.equal(refused.code, "LIMIT_NEW_PHONE");
  assert.equal(refused.releasesAt, new Date(NOW + 23 * HOUR).toISOString());
});

test("sans nouveau téléphone, rien ne change", async () => {
  const s = service({ since: null });
  assert.equal((await s.checkLimit(transfer(1_500_000))).allowed, true);
  assert.equal((await s.describeLimits({ userId: "u1", currency: "XOF" })).newPhone, null);
  await s.assertWithinLimits(transfer(1_500_000));
});

test("nouveau téléphone : petit envoi accepté, gros envoi refusé avec son motif", async () => {
  const s = service();
  assert.equal((await s.checkLimit(transfer(200_000))).allowed, true);
  const refused = await s.checkLimit(transfer(200_001));
  assert.equal(refused.allowed, false);
  assert.equal(refused.code, "LIMIT_NEW_PHONE");
  assert.equal(refused.limit, 200_000);
  assert.equal(refused.releasesAt, new Date(NOW + 22 * HOUR).toISOString());
  assert.match(describeLimitRefusal(refused, "F CFA"), /Nouveau téléphone.*200 000 F CFA.*Limite levée le 24 décembre/);
});

test("le total compte TOUS les rails, les retraits et les cagnottes : changer de rail ne rouvre rien", async () => {
  const s = service({
    rows: [
      sent(60_000, { flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", type: "WITHDRAW" }),
      sent(40_000, { flow: "PAYNOVAL_TO_CARD_PAYOUT", type: "TRANSFER" }),
    ],
    participations: [{ status: "confirmed", source: { amount: 50_000, currency: "XOF" }, createdAt: ago(1) }],
  });
  assert.equal((await s.checkLimit(transfer(50_000))).allowed, true);
  const refused = await s.checkLimit(transfer(50_001));
  assert.equal(refused.code, "LIMIT_NEW_PHONE");
  assert.equal(refused.remaining, 50_000);
});

test("ne comptent pas : les dépôts, l'argent revenu, et ce qui est parti AVANT ce téléphone", () => {
  const rows = [
    sent(500_000, { flow: "MOBILEMONEY_TO_PAYNOVAL", type: "DEPOSIT" }),
    sent(90_000, { status: "failed" }),
    sent(80_000, { hours: 3 }),
    sent(10_000),
    sent(7, { currency: "EUR" }),
  ];
  assert.equal(outgoingSince(rows, { currency: "XOF", since: ago(2) }), 10_000);
  // Sens inconnu : compté.
  assert.equal(outgoingSince([{ ...sent(5_000), flow: "?", operationType: null }], { currency: "XOF", since: ago(2) }), 5_000);
});

test("un dépôt reste libre", async () => {
  const deposit = { ...transfer(700_000), operation: "DEPOSIT", rail: "mobilemoney" };
  assert.equal((await service().checkLimit(deposit)).allowed, true);
});

test("l'écran « Mes plafonds » annonce ce que le refus appliquera", async () => {
  const s = service({ rows: [sent(150_000)] });
  const data = await s.describeLimits({ userId: "u1", currency: "XOF" });
  assert.deepEqual(data.newPhone, {
    currency: "XOF",
    limit: 200_000,
    used: 150_000,
    remaining: 50_000,
    until: new Date(NOW + 22 * HOUR).toISOString(),
  });
  for (const entry of data.limits) {
    if (entry.operation === "DEPOSIT") assert.ok(entry.availableNow > 50_000, entry.rail);
    else assert.equal(entry.availableNow, 50_000, `${entry.operation}/${entry.rail}`);
  }
  assert.equal((await s.checkLimit(transfer(50_001))).remaining, 50_000);
});

test("un plafond plus bas posé sur le compte reste appliqué", async () => {
  const s = service({
    account: { limits: { perTransaction: 1_000, daily: null, monthly: null, currency: "XOF", approved: false }, ...period(ago(1)) },
  });
  assert.equal((await s.checkLimit(transfer(1_001))).code, "LIMIT_PER_TRANSACTION");
});

test("date illisible : aucune opération ne passe", async () => {
  const broken = service({ account: { limits: null, ...period(ago(1)), newPhoneSince: "?" } });
  await assert.rejects(broken.checkLimit(transfer(1)), (e) => e.code === "LIMIT_ACCOUNT_UNREADABLE");
  await assert.rejects(broken.assertWithinLimits(transfer(1)), (e) => e.code === "LIMIT_ACCOUNT_UNREADABLE");
});

test("à la réservation : lu dans la transaction Mongo, l'opération en cours n'est pas comptée deux fois", async () => {
  const mine = sent(120_000);
  const sessions = [];
  const s = service({ rows: [sent(80_000), mine], participations: [], sessions });
  await s.assertWithinLimits(transfer(120_000, { transactionId: mine._id, session: "S" }));
  assert.deepEqual(sessions, ["S", "S"]);
  await assert.rejects(
    s.assertWithinLimits(transfer(120_001, { transactionId: mine._id, session: "S" })),
    (e) => e.status === 403 && e.code === "LIMIT_NEW_PHONE" && e.details.limit === 200_000 && e.details.currencyCode === "XOF" && e.expose === true
  );
});

test("à la réservation : les plafonds ORDINAIRES aussi, sur tous les comptes", async () => {
  const s = service({ since: null, rows: [sent(4_900_000, { hours: 5 })] });
  await s.assertWithinLimits(transfer(100_000));
  await assert.rejects(s.assertWithinLimits(transfer(100_001)), (e) => e.status === 403 && e.code === "LIMIT_ROLLING_24H" && e.details.limit === 5_000_000);
  await assert.rejects(s.assertWithinLimits(transfer(1, { rail: "inconnu", operation: null })), (e) => e.status === 403 && e.code === "LIMIT_UNDEFINED");
});

test("une panne de lecture remonte telle quelle : son étiquette déclenche le rejeu de la transaction", async () => {
  const conflict = Object.assign(new Error("WriteConflict"), { code: 112 });
  const s = createLimitService({
    now: () => NOW,
    loadAccount: async () => ({ limits: null }),
    policyService: { getActivePolicy: async () => ({ limits: DEFAULT_LIMITS, version: 0, source: "default" }) },
    models: { Transaction: collection(() => { throw conflict; }), CagnotteSettlement: null },
  });
  await assert.rejects(s.assertWithinLimits(transfer(1)), (e) => e === conflict);
});

test("les trois sorties d'argent revérifient APRÈS la réservation, dans sa transaction ; sinon AVANT toute écriture", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "../../src", rel), "utf8");
  for (const file of ["initiateInternal.js", "initiateExternalTransactions.js"]) {
    const src = read(`services/transactions/handlers/${file}`);
    const at = (text) => {
      assert.equal(src.split(text).length, 2, `${file} : « ${text} » une seule fois`);
      return src.indexOf(text);
    };
    const reserved = at("await reserveSenderFunds({");
    const before = at("if (!txSession) {\n        await assertWithinLimits();\n        await assertCode();\n");
    const after = at("if (txSession) {\n        await assertWithinLimits(tx._id);\n        await assertCode(tx._id);\n");
    const created = src.lastIndexOf("Transaction.create(", reserved);
    assert.ok(src.lastIndexOf("runInTransaction(session", before) > 0 && before < created && created < reserved && reserved < after, file);
    assert.ok(after < src.indexOf("tx.fundsReserved = true;", reserved), `${file} : avant de déclarer les fonds réservés`);
    assert.match(src.slice(before - 520, before), /session: txSession/);
  }
  const cagnotte = read("controllers/cagnotteSettlementController.js");
  const debited = cagnotte.indexOf("await debitPayerWallet({");
  const guard = cagnotte.indexOf("await getLimitService().assertWithinLimits({");
  assert.ok(debited > 0 && guard > debited);
  assert.equal(cagnotte.split("await debitPayerWallet({").length, 2);
  assert.match(cagnotte.slice(guard, guard + 220), /amount: gross,\s+session,/);
});

test("le refus arrive à l'app avec ses montants, comme celui du premier contrôle", async () => {
  const errorHandler = require("../../src/middleware/errorHandler");
  const error = await service().assertWithinLimits(transfer(200_001)).then(() => null, (e) => e);
  let body = null;
  const res = { status: () => res, json: (payload) => (body = payload) };
  errorHandler(error, { originalUrl: "/", method: "POST" }, res, () => {});
  assert.equal(body.code, "LIMIT_NEW_PHONE");
  assert.deepEqual(body.details, {
    currencyCode: "XOF",
    limit: 200_000,
    remaining: 200_000,
    releasesAt: new Date(NOW + 22 * HOUR).toISOString(),
  });
});

test("les dates se lisent sous les noms que le backend écrit", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../src/services/limits/limitService.js"), "utf8");
  assert.match(src, /projection: \{ limits: 1, currency: 1, newPhoneSince: 1, newPhoneUntil: 1 \}/);
});
