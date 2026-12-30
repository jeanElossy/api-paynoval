"use strict";

/**
 * PAIEMENTS D'INVITÉS PAR MOBILE MONEY — défauts prouvés sur base jetable (2026-12-30).
 *
 * Un test par défaut : chacun échoue si la faute revient.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "secret-de-test-secret-de-test";

const stub = (rel, exports) => {
  const path = require.resolve(rel);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const alerts = [];
const ledger = [];
const collected = [];
let pricing = async () => ({});
let scope = { mode: "live", currency: "CAD" };

stub("../src/utils/alert", { sendMoneyAlert: async (a) => void alerts.push(a) });
stub("../src/services/events/publisher", { publishDomainEvent: async () => {} });
stub("../src/services/cagnotte/cagnotteScope", { loadCagnotteScope: async () => scope, loadCagnotteScopeByCode: async () => scope });
stub("../src/services/cagnotte/participationPricing", {
  TX_TYPES: { PARTICIPATION: "CAGNOTTE_PARTICIPATION" },
  computeCagnottePricing: (args) => pricing(args),
});
stub("../src/providers/providerSelector", {
  getProviderAdapter: () => ({
    collect: async (order) => {
      collected.push(order);
      return { ok: true, providerReference: "co_1", status: "processing" };
    },
  }),
  amountLimits: async () => null,
});
stub("../src/services/ledgerService", {
  postCagnotteLotEntries: async (args) => void ledger.push(args),
  settlementObjectIdFromReference: (reference) => `id-${reference}`,
});
stub("../src/services/cagnotte/vaultPosition", { debitPosition: async () => {}, reverseRefundDebit: async () => {} });
stub("../src/utils/transactionRunner", { runWithTransaction: (_session, fn) => fn() });

const chain = (value) => {
  const query = { session: () => query, lean: async () => value };
  return query;
};
const fakeRefunds = {
  findOne: () => chain(null),
  create: async ([doc]) => [{ ...doc, toObject: () => doc }],
  findOneAndUpdate: () => chain({ status: "failed_reversed" }),
};
const fakeExternal = {
  findOne: () => chain({ _id: "ext", refunded: { source: 100, target: 100 } }),
  updateOne: async () => ({ modifiedCount: 1 }),
};
const conn = { models: { CollectionIntent: {} }, startSession: async () => ({ endSession: async () => {} }) };
stub("../src/config/db", { getTxConn: () => conn });
stub("../src/models/CagnotteRefundSettlement", () => fakeRefunds);
stub("../src/models/CagnotteExternalSettlement", () => fakeExternal);
stub("../src/models/CagnotteVaultPosition", () => ({}));

const { phoneFingerprint, matchesPhone } = require("../src/services/collections/payerPhone");
const { RAILS, initiateCollection } = require("../src/services/collections/collectionService");
const { openFilter } = require("../src/services/collections/collectionSync");
const { STATUS, initiateGuestRefund, handleGuestRefundWebhook } = require("../src/services/cagnotte/guestRefund");
const { makeGuestRefundRepo } = require("../src/services/cagnotte/guestRefundRepo");
const { syncGuestRefundsOnce } = require("../src/services/cagnotte/guestRefundSync");

const PHONE = "+2250701020304";
const SAME_ENDING = "+2250599990304";

test.beforeEach(() => {
  alerts.length = 0;
  ledger.length = 0;
  collected.length = 0;
  pricing = async () => ({});
  scope = { mode: "live", currency: "CAD" };
});

/* ------------------------------------------------------------ encaissement */

test("rappel perdu : la reprise cherche les paiements sous leur opérateur", () => {
  const filter = openFilter(new Date());
  for (const operator of RAILS.mobilemoney) {
    assert.ok(filter.provider.$in.includes(operator), `${operator} : jamais relu`);
  }
  assert.equal(filter.rail, "mobilemoney");
});

function collections() {
  const docs = new Map();
  return {
    docs,
    models: {
      CollectionIntent: {
        findById: (id) => ({ lean: async () => docs.get(String(id)) || null }),
        create: async (doc) => (docs.set(String(doc._id), { ...doc }), doc),
        updateOne: async (filter, change) => Object.assign(docs.get(String(filter._id)), change.$set),
      },
    },
  };
}

const gift = (over = {}) => ({
  idempotencyKey: "cle-de-test-0001",
  rail: "mobilemoney",
  provider: "wave",
  amount: 1000,
  currency: "XOF",
  purpose: "cagnotte_participation",
  target: { cagnotteId: "0123456789abcdef01234567", cagnotteCode: "PN-ABC" },
  payer: { phone: PHONE, displayName: "Awa Koné", country: "CI" },
  ...over,
});

test("même clé, même paiement : un seul ordre ; autre paiement : refusé", async () => {
  const db = collections();
  await initiateCollection(db, gift());
  assert.equal((await initiateCollection(db, gift())).replayed, true);

  const others = [
    { amount: 90000 },
    { provider: "orange" },
    { target: { cagnotteId: "ffffffffffffffffffffffff", cagnotteCode: "PN-ABC" } },
    { payer: { phone: SAME_ENDING, displayName: "Awa Koné", country: "CI" } },
  ];
  for (const over of others) {
    await assert.rejects(initiateCollection(db, gift(over)), { statusCode: 422, code: "IDEMPOTENCY_KEY_REUSED" }, JSON.stringify(over));
  }
  assert.equal(collected.length, 1);
});

test("impossible à créditer : refusé AVANT de débiter l'invité", async () => {
  const db = collections();
  const seen = [];
  pricing = async (args) => {
    seen.push(args);
    throw Object.assign(new Error("Montant trop faible."), { statusCode: 400, code: "AMOUNT_TOO_LOW_AFTER_FEES" });
  };
  await assert.rejects(initiateCollection(db, gift({ amount: 2 })), { statusCode: 400, code: "AMOUNT_TOO_LOW_AFTER_FEES" });
  assert.deepEqual([seen[0].sourceCurrency, seen[0].targetCurrency, seen[0].amount], ["XOF", "CAD", 2]);

  pricing = async () => {
    throw Object.assign(new Error("taux"), { statusCode: 503, code: "FX_UNAVAILABLE" });
  };
  await assert.rejects(initiateCollection(db, gift()), { statusCode: 503, code: "FX_UNAVAILABLE" });

  scope = null;
  await assert.rejects(initiateCollection(db, gift()), { statusCode: 404, code: "CAGNOTTE_NOT_FOUND" });
  assert.equal(collected.length, 0);
  assert.equal(db.docs.size, 0);
});

test("filtrage : le nom du payeur est lu là où la passerelle l'envoie", async () => {
  const screening = require("../src/services/risk/sanctionsScreening");
  const real = screening.screenTransactionCounterparties;
  const screened = [];
  screening.screenTransactionCounterparties = async (input) => (screened.push(input), { enabled: true, checked: true });
  delete require.cache[require.resolve("../src/middleware/publicCollectionAml")];
  const guard = require("../src/middleware/publicCollectionAml");
  screening.screenTransactionCounterparties = real;

  const run = async (body) => {
    const out = {};
    const res = { status: (c) => ((out.status = c), res), json: (b) => ((out.body = b), res) };
    await guard({ body }, res, () => (out.passed = true));
    return out;
  };

  assert.equal((await run(gift())).passed, true);
  assert.deepEqual(screened[0].user, { fullName: "Awa Koné", phone: PHONE, country: "CI" });
  assert.equal(screened[0].phoneNumber, PHONE);

  const anonymous = await run(gift({ payer: { phone: PHONE, displayName: " ", country: "CI" } }));
  assert.deepEqual([anonymous.status, anonymous.body.code], [400, "PAYER_NAME_REQUIRED"]);
  assert.equal(screened.length, 1);
});

/* ----------------------------------------------------------- remboursement */

test("l'empreinte compare le numéro entier, et avoue quand elle ne sait pas", () => {
  const stored = phoneFingerprint(PHONE, "secret-a");
  assert.equal(matchesPhone(stored, "00225 07 01 02 03 04", "secret-a"), true);
  assert.equal(matchesPhone(stored, SAME_ENDING, "secret-a"), false);
  assert.equal(matchesPhone(stored, PHONE, "secret-b"), null);
  assert.equal(matchesPhone("", PHONE, "secret-a"), null);
  assert.doesNotMatch(stored, /0701020304/);
});

const ORIGINAL = {
  _id: "ext",
  mode: "live",
  reference: "CAGEXT-0123456789",
  schemaVersion: 2,
  rail: "mobilemoney",
  provider: "wave",
  providerReference: "co_1",
  cagnotteId: "c1",
  vaultId: "v1",
  collected: { amount: 1000, currency: "XOF" },
  netSource: 1000,
  netToVault: { amount: 1000, currency: "XOF" },
};

const refundRequest = (payoutPhone) => ({
  reference: "CAGREF-1",
  idempotencyKey: "cle-remboursement",
  participationReference: ORIGINAL.reference,
  initiatedByUserId: "admin",
  payoutPhone,
});

function refundDeps({ original = ORIGINAL } = {}) {
  const reserved = [];
  return {
    reserved,
    now: () => new Date(),
    getAdapter: () => ({ payout: async () => ({ ok: true, status: "processing", providerReference: "po_1" }) }),
    repo: {
      findRefundByReference: async () => null,
      findExternalSettlement: async () => original,
      findCollectionIntent: async () => ({ payerPhoneLast4: "0304", payerPhoneFingerprint: phoneFingerprint(PHONE), payerDisplayName: "Awa Koné" }),
      reserve: async ({ doc }) => (reserved.push(doc), { refund: { _id: "r1", ...doc } }),
      incrementAttempts: async () => {},
      setStatus: async (_id, _from, status) => ({ ...reserved[0], status }),
    },
  };
}

test("remboursement vers un autre numéro finissant pareil : refusé, rien n'est réservé", async () => {
  const deps = refundDeps();
  await assert.rejects(initiateGuestRefund(refundRequest(SAME_ENDING), deps), { status: 422, code: "PAYOUT_PHONE_MISMATCH" });
  assert.equal(deps.reserved.length, 0);

  await initiateGuestRefund(refundRequest(PHONE), deps);
  assert.equal(deps.reserved[0].mode, "live");
});

test("aucun versement réel depuis une cagnotte de simulation", async () => {
  const deps = refundDeps({ original: { ...ORIGINAL, mode: "sandbox" } });
  await assert.rejects(initiateGuestRefund(refundRequest(PHONE), deps), { status: 403 });
  assert.equal(deps.reserved.length, 0);
});

test("le grand livre reçoit le mode : sans lui, aucun remboursement d'invité n'aboutissait", async () => {
  const repo = makeGuestRefundRepo();
  const doc = {
    mode: "live",
    reference: "CAGREF-1",
    refundSource: { amount: 100, currency: "XOF" },
    refundTarget: { amount: 100, currency: "XOF" },
    payout: { provider: "wave" },
  };
  await repo.reserve({ original: ORIGINAL, refundedSource: 0, refundedTarget: 0, amounts: { refundSource: 100, refundTarget: 100 }, doc, lots: [{}] });
  await repo.compensate({ refund: { _id: "r1", ...doc }, error: { code: "X" }, reversalLots: [{}], at: new Date() });
  await repo.compensate({ refund: { _id: "r2", ...doc, mode: undefined }, error: { code: "X" }, reversalLots: [{}], at: new Date() });
  assert.deepEqual(ledger.map((entry) => entry.mode), ["live", "live", "live"]);
});

const openRefund = (over = {}) => ({
  _id: "r1",
  kind: "PAYOUT",
  reference: "CAGREF-1",
  status: STATUS.SUBMITTED,
  createdAt: new Date(Date.now() - 45 * 60 * 1000),
  refundSource: { amount: 100, currency: "XOF" },
  refundTarget: { amount: 100, currency: "XOF" },
  ...over,
  payout: { rail: "mobilemoney", provider: "wave", providerReference: "po_1", ...over.payout },
});

function syncDeps(refund, retrieval) {
  const log = { statuses: [], compensated: [], touched: 0 };
  return {
    log,
    now: () => new Date(),
    alert: async (a) => void alerts.push(a),
    retrieve: async (args) => ((log.read = args), retrieval),
    repo: {
      findOpenPayouts: async () => [refund],
      findRefundForWebhook: async () => refund,
      findRefundByReference: async () => refund,
      setStatus: async (_id, _from, status, set) => (log.statuses.push([status, set]), { ...refund, status }),
      compensate: async ({ error }) => (log.compensated.push(error.code), true),
      touch: async () => void (log.touched += 1),
    },
  };
}

const order = (canonicalStatus, over = {}) => ({
  outcome: "ok",
  found: true,
  object: { id: "po_1", canonicalStatus, amount: 100, currency: "XOF", ...over },
});

test("rappel de versement perdu : le sort est relu chez l'opérateur", async () => {
  const failed = syncDeps(openRefund(), order("failed"));
  assert.equal((await syncGuestRefundsOnce({ deps: failed })).settled, 1);
  assert.deepEqual(failed.log.compensated, ["PAYOUT_FAILED_AT_PROVIDER"]);
  assert.deepEqual(failed.log.read, { kind: "payout", providerReference: "po_1" });

  const unknown = openRefund({ status: STATUS.UNCERTAIN, payout: { providerReference: null } });
  const paid = syncDeps(unknown, order("completed"));
  await syncGuestRefundsOnce({ deps: paid });
  assert.equal(paid.log.statuses[0][0], STATUS.SUCCEEDED);
  assert.deepEqual(paid.log.read, { kind: "payout", reference: "CAGREF-1" });
});

test("versement inconnu de l'opérateur : coffre recrédité après 30 minutes, jamais avant", async () => {
  const absent = { outcome: "ok", found: false };
  const uncertain = { status: STATUS.UNCERTAIN, payout: { providerReference: null } };

  const late = syncDeps(openRefund(uncertain), absent);
  await syncGuestRefundsOnce({ deps: late });
  assert.deepEqual(late.log.compensated, ["PAYOUT_NOT_CREATED"]);

  const early = syncDeps(openRefund({ ...uncertain, createdAt: new Date(Date.now() - 15 * 60 * 1000) }), absent);
  await syncGuestRefundsOnce({ deps: early });
  assert.deepEqual([early.log.compensated, early.log.touched], [[], 1]);

  const down = syncDeps(openRefund(uncertain), { outcome: "uncertain" });
  await syncGuestRefundsOnce({ deps: down });
  assert.deepEqual([down.log.compensated, down.log.touched], [[], 1]);
});

test("un montant différent relu chez l'opérateur ne règle rien", async () => {
  const deps = syncDeps(openRefund(), order("completed", { amount: 5 }));
  assert.equal((await syncGuestRefundsOnce({ deps })).errors, 1);
  assert.deepEqual(deps.log.statuses, []);
});

test("verdicts contradictoires : rien n'est défait, l'équipe est prévenue", async () => {
  const cases = [
    [STATUS.REVERSED, "completed", "GUEST_REFUND_PAID_AFTER_REVERSAL"],
    [STATUS.SUCCEEDED, "failed", "GUEST_REFUND_FAILED_AFTER_SUCCESS"],
  ];
  for (const [status, providerStatus, type] of cases) {
    alerts.length = 0;
    const deps = syncDeps(openRefund({ status }));
    deps.repo.setStatus = async () => null;
    deps.repo.compensate = async () => false;
    const out = await handleGuestRefundWebhook({ reference: "CAGREF-1", providerStatus }, deps);
    assert.equal(out.body.status, status);
    assert.deepEqual(alerts.map((a) => a.type), [type]);
  }

  // Un simple rejeu n'alerte pas.
  alerts.length = 0;
  const replay = syncDeps(openRefund({ status: STATUS.SUCCEEDED }));
  replay.repo.setStatus = async () => null;
  await handleGuestRefundWebhook({ reference: "CAGREF-1", providerStatus: "completed" }, replay);
  assert.equal(alerts.length, 0);
});
