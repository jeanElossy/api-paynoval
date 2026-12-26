"use strict";

/**
 * Adaptateur Monerails (`src/providers/mobilemoney/monerailsAdapter.js`).
 *
 * Les dépendances (client, configuration, horloge) sont injectées : aucun
 * réseau. Ce qui est figé ici :
 *   - l'ordre envoyé (montant en unités mineures, numéro, opérateur, référence,
 *     clé d'idempotence stable) ;
 *   - une issue inconnue n'est JAMAIS un échec (fonds gardés, relecture) ;
 *   - un rappel n'est cru qu'après relecture chez Monerails ;
 *   - rien de personnel ne ressort (numéro, nom).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const { createMonerailsAdapter } = require("../../src/providers/mobilemoney/monerailsAdapter");
const { OUTCOMES } = require("../../src/providers/monerails/monerailsRules");

const SECRET = "whsec_unit_test_secret";
const NOW_MS = 1_800_000_000_000;

function baseConfig(overrides = {}) {
  return {
    expectedLivemode: false,
    webhookSecrets: [SECRET],
    toleranceSec: 300,
    redirectHosts: [],
    ...overrides,
  };
}

/** Faux client : chaque méthode lit sa réponse dans `replies[nom]`. */
function fakeClient(replies = {}) {
  const calls = [];
  const handler = {
    get(_t, name) {
      return async (...args) => {
        calls.push({ name, args });
        const reply = replies[name];
        if (!reply) throw new Error(`appel inattendu : ${String(name)}`);
        return typeof reply === "function" ? reply(...args) : reply;
      };
    },
  };
  return { calls, client: new Proxy({}, handler) };
}

function adapterWith(replies, cfg = baseConfig()) {
  const fake = fakeClient(replies);
  const adapter = createMonerailsAdapter({
    getConfig: () => cfg,
    getClient: () => ({ client: fake.client, cfg }),
    now: () => NOW_MS,
    logger: { warn() {}, error() {}, info() {} },
  });
  return { adapter, calls: fake.calls };
}

const collectInput = {
  txReference: "PNV-DEP001",
  amount: 10000,
  currency: "XOF",
  country: "Côte d'Ivoire",
  operator: "orange",
  sender: { phone: "+2250700000001", name: "Awa Koné" },
  metadata: { txCoreTransactionId: "65f0c0ffee" },
};

const payoutInput = {
  txReference: "PNV-OUT001",
  amount: 25000,
  currency: "XOF",
  country: "SN",
  operator: "wave",
  recipient: { phone: "+221700000001", name: "Moussa Diop" },
};

/* ── Encaissement ─────────────────────────────────────────────────────────── */

test("encaissement : ordre exact, clé stable, action du payeur en liste blanche", async () => {
  const { adapter, calls } = adapterWith({
    createCollection: {
      outcome: OUTCOMES.OK,
      data: {
        id: "col_123",
        object: "collection",
        livemode: false,
        status: "pending",
        amount: 10000,
        currency: "XOF",
        client_reference: "PNV-DEP001",
        customer: { name: "Awa Koné", phone: "2250700000001", country: "CI" },
        next_action: { type: "otp", message: "Enter code", ussd_code: "#144*82#" },
      },
    },
  });

  const res = await adapter.collect(collectInput);

  const [body, key] = calls[0].args;
  assert.deepEqual(body, {
    amount: 10000,
    currency: "XOF",
    phone: "2250700000001",
    operator: "ORANGE",
    country: "CI",
    customer: { name: "Awa Koné" },
    description: "PayNoval",
    client_reference: "PNV-DEP001",
    metadata: { tx_core_id: "65f0c0ffee" },
  });
  assert.equal(key, "paynoval:collection:PNV-DEP001");

  assert.equal(res.ok, true);
  assert.equal(res.providerReference, "col_123");
  assert.equal(res.status, "processing");
  assert.deepEqual(res.nextAction, { type: "mobile_money_otp", ussdCode: "#144*82#" });

  // Ni numéro ni nom dans ce qui sera conservé.
  const kept = JSON.stringify(res.raw);
  assert.equal(kept.includes("0700000001"), false);
  assert.equal(kept.includes("Awa"), false);
});

test("encaissement : montant fractionnaire ⇒ refus AVANT tout appel", async () => {
  const { adapter, calls } = adapterWith({});
  const res = await adapter.collect({ ...collectInput, amount: 10000.5 });

  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "AMOUNT_NOT_WHOLE");
  assert.equal(res.raw.providerCode, "MONERAILS_AMOUNT_NOT_WHOLE");
  assert.equal(calls.length, 0);
});

test("encaissement : sans clé valide, l'erreur de configuration REMONTE (503)", async () => {
  const err = Object.assign(new Error("Monerails indisponible"), { status: 503, code: "MONERAILS_KEY_MISSING" });
  const adapter = createMonerailsAdapter({
    getConfig: () => baseConfig(),
    getClient: () => {
      throw err;
    },
    logger: { warn() {}, error() {} },
  });

  await assert.rejects(() => adapter.collect(collectInput), { code: "MONERAILS_KEY_MISSING" });
});

/* ── Versement ────────────────────────────────────────────────────────────── */

test("versement : ordre exact vers le numéro, l'opérateur et le pays du bénéficiaire", async () => {
  const { adapter, calls } = adapterWith({
    createPayout: {
      outcome: OUTCOMES.OK,
      data: { id: "po_1", livemode: false, status: "processing", amount: 25000, currency: "XOF" },
    },
  });

  const res = await adapter.payout(payoutInput);
  const [body, key] = calls[0].args;

  assert.deepEqual(body.recipient, {
    type: "mobile_money",
    name: "Moussa Diop",
    phone: "221700000001",
    operator: "WAVE",
    country: "SN",
  });
  assert.equal(body.amount, 25000);
  assert.equal(body.client_reference, "PNV-OUT001");
  assert.equal(key, "paynoval:payout:PNV-OUT001");
  assert.equal(res.ok, true);
  assert.equal(res.status, "processing");
  assert.equal(res.nextAction, null);
});

test("versement : un nouvel essai change la clé, jamais la référence", async () => {
  const { adapter, calls } = adapterWith({
    createPayout: { outcome: OUTCOMES.OK, data: { id: "po_2", livemode: false, status: "pending" } },
  });

  await adapter.payout({ ...payoutInput, attempt: 2 });
  assert.equal(calls[0].args[1], "paynoval:payout:PNV-OUT001:2");
  assert.equal(calls[0].args[0].client_reference, "PNV-OUT001");
});

test("versement : issue INCONNUE ⇒ jamais un échec (fonds gardés, relecture)", async () => {
  const { adapter } = adapterWith({
    createPayout: { outcome: OUTCOMES.UNCERTAIN, status: null, error: { code: "TIMEOUT" } },
  });

  const res = await adapter.payout(payoutInput);

  assert.equal(res.ok, true);
  assert.equal(res.uncertain, true);
  assert.equal(res.providerReference, null);
  assert.equal(res.status, "processing");
  assert.equal(res.externalStatus, "SUBMISSION_UNCERTAIN");
});

test("versement : 2xx sans identifiant ⇒ incertain, pas accepté", async () => {
  const { adapter } = adapterWith({
    createPayout: { outcome: OUTCOMES.OK, data: { livemode: false, status: "pending" } },
  });
  const res = await adapter.payout(payoutInput);
  assert.equal(res.uncertain, true);
  assert.equal(res.providerReference, null);
});

test("versement : solde Monerails insuffisant ⇒ ATTENTE de liquidité, pas un échec", async () => {
  const { adapter } = adapterWith({
    createPayout: {
      outcome: OUTCOMES.INSUFFICIENT_LIQUIDITY,
      status: 402,
      error: { code: "balance_insufficient", requestId: "req_1" },
    },
  });

  const res = await adapter.payout(payoutInput);
  assert.equal(res.ok, true);
  assert.equal(res.liquidityHold, true);
  assert.equal(res.externalStatus, "AWAITING_LIQUIDITY");
  assert.equal(res.status, "processing");
});

test("versement : refus 4xx ⇒ ok:false avec un code nommé (fonds rendables)", async () => {
  const { adapter } = adapterWith({
    createPayout: {
      outcome: OUTCOMES.REFUSED,
      status: 400,
      error: { code: "parameter_invalid", requestId: "req_2", param: "recipient.phone" },
    },
  });

  const res = await adapter.payout(payoutInput);
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "OPERATOR_REFUSED");
  assert.equal(res.raw.providerCode, "parameter_invalid");
  assert.equal(res.raw.param, "recipient.phone");
});

test("versement : nom du bénéficiaire absent ⇒ refus avant tout appel", async () => {
  const { adapter, calls } = adapterWith({});
  const res = await adapter.payout({ ...payoutInput, recipient: { phone: "+221700000001" } });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "RECIPIENT_NAME_REQUIRED");
  assert.equal(calls.length, 0);
});

test("versement : numéro d'un autre pays que la destination ⇒ refus avant tout appel", async () => {
  const { adapter, calls } = adapterWith({});
  const res = await adapter.payout({ ...payoutInput, country: "CI" });
  assert.equal(res.errorCode, "PHONE_COUNTRY_MISMATCH");
  assert.equal(calls.length, 0);
});

/* ── Relecture ────────────────────────────────────────────────────────────── */

test("relecture par référence : aucun objet, un objet, plusieurs (anomalie)", async () => {
  const item = (id) => ({ id, livemode: false, status: "succeeded", amount: 100, currency: "XOF", client_reference: "PNV-1" });

  const none = adapterWith({ listPayoutsByReference: { outcome: OUTCOMES.OK, data: { object: "list", data: [] } } });
  assert.deepEqual(await none.adapter.retrieve({ kind: "payout", reference: "PNV-1" }), {
    outcome: "ok",
    found: false,
  });

  const one = adapterWith({
    listPayoutsByReference: { outcome: OUTCOMES.OK, data: { object: "list", data: [item("po_1")] } },
  });
  const r1 = await one.adapter.retrieve({ kind: "payout", reference: "PNV-1" });
  assert.equal(r1.found, true);
  assert.equal(r1.object.id, "po_1");
  assert.equal(r1.object.canonicalStatus, "completed");

  const many = adapterWith({
    listPayoutsByReference: {
      outcome: OUTCOMES.OK,
      data: { object: "list", data: [item("po_1"), item("po_2"), { ...item("po_3"), client_reference: "AUTRE" }] },
    },
  });
  const r2 = await many.adapter.retrieve({ kind: "payout", reference: "PNV-1" });
  assert.equal(r2.multiple, true);
  assert.equal(r2.objects.length, 2);
});

/* ── Rappels ──────────────────────────────────────────────────────────────── */

function signedRequest(event, { secret = SECRET, t = Math.floor(NOW_MS / 1000) } = {}) {
  const rawBody = JSON.stringify(event);
  const v1 = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return { headers: { "monerail-signature": `t=${t},v1=${v1}` }, rawBody, body: event };
}

const payoutObject = {
  id: "po_77",
  object: "payout",
  livemode: false,
  status: "succeeded",
  amount: 25000,
  currency: "XOF",
  fee: 375,
  client_reference: "PNV-OUT001",
  recipient: { name: "Moussa Diop", phone: "221700000001", operator: "WAVE" },
};

function event(type, object) {
  return { id: "evt_1", object: "event", type, livemode: false, created_at: "2026-12-14T00:00:00Z", data: { object } };
}

test("rappel : signature fausse ⇒ non vérifié, AUCUNE relecture", async () => {
  const { adapter, calls } = adapterWith({});
  const req = signedRequest(event("payout.succeeded", payoutObject), { secret: "whsec_pirate" });

  const parsed = await adapter.parseWebhook(req);
  assert.equal(parsed.verified, false);
  assert.equal(parsed.verificationReason, "BAD_SIGNATURE");
  assert.equal(calls.length, 0);
});

test("rappel : la RELECTURE fait foi — un « succès » annoncé mais échoué chez Monerails reste un échec", async () => {
  const { adapter, calls } = adapterWith({
    retrievePayout: { outcome: OUTCOMES.OK, data: { ...payoutObject, status: "failed", failure_code: "failed" } },
  });

  const parsed = await adapter.parseWebhook(signedRequest(event("payout.succeeded", payoutObject)));

  assert.equal(calls[0].name, "retrievePayout");
  assert.equal(calls[0].args[0], "po_77");
  assert.equal(parsed.verified, true);
  assert.equal(parsed.externalStatus, "failed");
  assert.equal(parsed.status, "failed");
  assert.equal(parsed.txReference, "PNV-OUT001");
  assert.equal(parsed.providerReference, "po_77");
  assert.equal(parsed.amount, 25000);
  assert.equal(parsed.amountVerified, true);

  const kept = JSON.stringify(parsed);
  assert.equal(kept.includes("221700000001"), false);
  assert.equal(kept.includes("Moussa"), false);
});

test("rappel : montant, devise ou référence contredits par la relecture ⇒ refusé", async () => {
  for (const tamper of [{ amount: 1 }, { currency: "XAF" }, { client_reference: "PNV-AUTRE" }]) {
    const { adapter } = adapterWith({
      retrievePayout: { outcome: OUTCOMES.OK, data: { ...payoutObject } },
    });
    const parsed = await adapter.parseWebhook(signedRequest(event("payout.succeeded", { ...payoutObject, ...tamper })));
    assert.equal(parsed.verified, false, JSON.stringify(tamper));
    assert.equal(parsed.verificationReason, "RETRIEVAL_MISMATCH");
  }
});

test("rappel : objet introuvable chez Monerails ⇒ refusé", async () => {
  const { adapter } = adapterWith({
    retrievePayout: { outcome: OUTCOMES.REFUSED, status: 404, error: { code: "resource_missing" } },
  });
  const parsed = await adapter.parseWebhook(signedRequest(event("payout.failed", payoutObject)));
  assert.equal(parsed.verified, false);
  assert.equal(parsed.verificationReason, "RETRIEVAL_NOT_FOUND");
});

test("rappel : relecture impossible ⇒ 503 (Monerails réessaiera)", async () => {
  const { adapter } = adapterWith({
    retrievePayout: { outcome: OUTCOMES.UNCERTAIN, status: null, error: { code: "TIMEOUT" } },
  });
  await assert.rejects(
    () => adapter.parseWebhook(signedRequest(event("payout.succeeded", payoutObject))),
    (err) => err.status === 503 && err.code === "MONERAILS_RETRIEVAL_UNAVAILABLE"
  );
});

test("rappel : événement d'un autre monde ⇒ refusé, sans relecture", async () => {
  const { adapter, calls } = adapterWith({});
  const parsed = await adapter.parseWebhook(
    signedRequest({ ...event("payout.succeeded", payoutObject), livemode: true })
  );
  assert.equal(parsed.verified, false);
  assert.equal(parsed.verificationReason, "LIVEMODE_MISMATCH");
  assert.equal(calls.length, 0);
});

test("rappel : événement authentique sans règlement ⇒ acquitté, sans relecture", async () => {
  const { adapter, calls } = adapterWith({});
  const parsed = await adapter.parseWebhook(signedRequest(event("card.funded", { id: "card_1" })));
  assert.deepEqual(
    { verified: parsed.verified, ignored: parsed.ignored, eventType: parsed.eventType },
    { verified: true, ignored: true, eventType: "card.funded" }
  );
  assert.equal(calls.length, 0);
});

test("rappel : l'adaptateur réel n'accepte un rappel que s'il a été vérifié (« ignored » exige la signature)", async () => {
  const { adapter } = adapterWith({});
  const parsed = await adapter.parseWebhook(
    signedRequest(event("card.funded", { id: "card_1" }), { secret: "whsec_pirate" })
  );
  assert.equal(parsed.verified, false);
  assert.equal(parsed.ignored, undefined);
});

/* ── Code du payeur ───────────────────────────────────────────────────────── */

test("code du payeur : transmis à Monerails, code invalide refusé localement", async () => {
  const { adapter, calls } = adapterWith({
    authorizeCollection: { outcome: OUTCOMES.OK, data: { id: "col_1", livemode: false, status: "processing" } },
  });

  const ok = await adapter.authorizeCollection({ providerReference: "col_1", otp: "123456" });
  assert.equal(ok.outcome, "ok");
  assert.equal(ok.status, "processing");
  assert.deepEqual(calls[0].args, ["col_1", "123456"]);

  await assert.rejects(() => adapter.authorizeCollection({ providerReference: "col_1", otp: "12" }), {
    code: "OTP_INVALID",
  });
});

test("nom du titulaire : capacité absente chez Monerails", async () => {
  const { adapter } = adapterWith({});
  assert.deepEqual(await adapter.lookupAccountName({ phoneE164: "+2250700000001" }), { supported: false });
});

/* ── Ce que voit l'utilisateur ────────────────────────────────────────────── */

test("l'utilisateur voit son opérateur, jamais « Monerails » (codes et messages neutres)", async () => {
  const cases = [
    adapterWith({}).adapter.payout({ ...payoutInput, amount: 1.5 }),
    adapterWith({}).adapter.payout({ ...payoutInput, country: "Atlantide" }),
    adapterWith({}).adapter.payout({ ...payoutInput, operator: "mpesa" }),
    adapterWith({
      createPayout: { outcome: OUTCOMES.REFUSED, status: 400, error: { code: "phone_invalid" } },
    }).adapter.payout(payoutInput),
    adapterWith({
      createPayout: { outcome: OUTCOMES.REFUSED, status: 400, error: { code: "weird_code" } },
    }).adapter.payout(payoutInput),
  ];

  const results = await Promise.all(cases);
  for (const res of results) {
    assert.equal(res.ok, false);
    assert.equal(/monerails/i.test(res.errorCode), false, res.errorCode);
    assert.equal(/monerails/i.test(res.errorMessage), false, res.errorMessage);
  }
  assert.equal(results[3].errorCode, "PHONE_INVALID");
  assert.equal(results[4].errorCode, "OPERATOR_REFUSED");
});

test("une panne de configuration ne montre au client ni la variable ni le prestataire", () => {
  const errorHandler = require("../../src/middleware/errorHandler");
  const { requireApiConfig } = require("../../src/providers/monerails/monerailsClient");

  let caught;
  try {
    requireApiConfig({ APP_ENV: "production", MONERAILS_API_KEY: "mr_test_SECRETKEY0001" });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "la clé de test en production doit lever");

  let body = null;
  const res = {
    status() {
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  errorHandler(caught, { originalUrl: "/x", method: "POST" }, res, () => {});

  assert.equal(body.status, 503);
  assert.equal(/monerails|MONERAILS_|mr_test/i.test(JSON.stringify(body)), false, JSON.stringify(body));
});

test("402 recipient_invalid : refus DÉFINITIF (fonds rendables), jamais une attente de liquidité", async () => {
  const { adapter } = adapterWith({
    createPayout: {
      outcome: OUTCOMES.REFUSED,
      status: 402,
      error: { code: "recipient_invalid", requestId: "req_7" },
    },
  });
  const res = await adapter.payout(payoutInput);
  assert.equal(res.ok, false);
  assert.equal(res.liquidityHold, undefined);
  assert.equal(res.errorCode, "RECIPIENT_INVALID");
  assert.equal(res.raw.providerCode, "recipient_invalid");

  const { classifyResponse } = require("../../src/providers/monerails/monerailsRules");
  assert.equal(classifyResponse({ status: 402, errorCode: "recipient_invalid" }), OUTCOMES.REFUSED);
  assert.equal(classifyResponse({ status: 402, errorCode: "balance_insufficient" }), OUTCOMES.INSUFFICIENT_LIQUIDITY);
  // 503 provider_insufficient_funds : issue inconnue (5xx non mémorisé), relue par la reprise.
  assert.equal(classifyResponse({ status: 503, errorCode: "provider_insufficient_funds" }), OUTCOMES.UNCERTAIN);
});

/* Page de l'opérateur (2026-12-26) : un dépôt Wave restait bloqué sans que rien ne le dise. */
const PAGE = { type: "redirect", url: "https://pay.example.test/c/SECRET-SESSION?token=SECRET" };

function collectWith(nextAction, cfg) {
  const logs = [];
  const log = (level) => (message, context) => logs.push({ level, message, context });
  const data = { id: "col_1", status: "pending", livemode: false, client_reference: "PNV-PAGE1", next_action: nextAction };
  const reply = { outcome: OUTCOMES.OK, status: 201, data };
  const adapter = createMonerailsAdapter({
    getClient: () => ({ client: fakeClient({ createCollection: reply, authorizeCollection: reply }).client, cfg: baseConfig(cfg) }),
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
  });
  const order = { txReference: "PNV-PAGE1", amount: 10000, currency: "XOF", country: "CI", operator: "wave", sender: { phone: "+2250700000001", name: "Awa Test" } };
  return { adapter, logs, order };
}

test("mode test, page du simulateur : non ouverte, le journal nomme le SITE, jamais l'adresse complète", async () => {
  const { adapter, logs, order } = collectWith(PAGE);
  const result = await adapter.collect(order);
  assert.deepEqual(result.nextAction, { type: "mobile_money_redirect_unavailable" });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "warn", "rien n'est bloqué en test : ce n'est pas une erreur");
  assert.match(logs[0].message, /MODE TEST[\s\S]*valide le dépôt seul/);
  assert.deepEqual(logs[0].context, { reference: "PNV-PAGE1", site: "pay.example.test" });
  assert.doesNotMatch(JSON.stringify(logs), /SECRET/);
});

test("page refusée après un code, ou adresse illisible : dit aussi", async () => {
  const after = collectWith(PAGE);
  await after.adapter.authorizeCollection({ providerReference: "col_1", otp: "482913" });
  assert.equal(after.logs[0].context.site, "pay.example.test");

  const broken = collectWith({ type: "redirect", url: "pas une adresse" });
  await broken.adapter.collect(broken.order);
  assert.equal(broken.logs[0].context.site, "illisible");
});

test("⚠️ PRODUCTION : l'adresse rendue par Monerails est suivie, un site nouveau est nommé sans son adresse", async () => {
  const page = { type: "redirect", url: "https://checkout.example.com/c/SECRET-SESSION?token=SECRET" };
  const live = collectWith(page, { trustReceivedPage: true, redirectHosts: ["pay.wave.com"] });
  assert.deepEqual((await live.adapter.collect(live.order)).nextAction, { type: "mobile_money_redirect", url: page.url });
  assert.deepEqual(live.logs.map((l) => [l.level, l.context]), [["info", { reference: "PNV-PAGE1", site: "checkout.example.com" }]]);
  assert.doesNotMatch(JSON.stringify(live.logs), /SECRET/);

  const wave = collectWith({ type: "redirect", url: "https://pay.wave.com/c/abc" }, { trustReceivedPage: true, redirectHosts: ["pay.wave.com"] });
  assert.equal((await wave.adapter.collect(wave.order)).nextAction.type, "mobile_money_redirect");
  assert.deepEqual(wave.logs, [], "site connu : rien à dire");
});

test("⚠️ PRODUCTION : une adresse dangereuse reste refusée, et c'est une erreur au journal", async () => {
  for (const url of [
    "http://checkout.example.com/c", "https://user:pw@checkout.example.com/c", "https://127.0.0.1/c", "https://[::1]/c",
    "https://localhost/c", "https://caisse.local/c", "https://checkout.example.com:8443/c", "intent://pay", "javascript:alert(1)", "",
  ]) {
    const live = collectWith({ type: "redirect", url }, { trustReceivedPage: true });
    assert.deepEqual((await live.adapter.collect(live.order)).nextAction, { type: "mobile_money_redirect_unavailable" }, url);
    assert.equal(live.logs[0].level, "error", url);
    assert.match(live.logs[0].message, /REFUSÉE[\s\S]*CONSÉQUENCE/);
  }
});

test("page autorisée, ou aucune page : rien au journal", async () => {
  const open = collectWith(PAGE, { redirectHosts: ["pay.example.test"] });
  assert.equal((await open.adapter.collect(open.order)).nextAction.url, PAGE.url);
  const approval = collectWith({ type: "customer_approval" });
  await approval.adapter.collect(approval.order);
  assert.deepEqual([...open.logs, ...approval.logs], []);
});
