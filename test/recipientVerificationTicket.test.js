"use strict";

/**
 * Ticket de vérification du titulaire + plafond partagé (2026-12-13).
 *
 * Constaté : l'initiation revérifiait le numéro à chaque transfert (second
 * appel à l'opérateur, jusqu'à 5 s de plus), HORS du plafond de 20
 * consultations / heure / compte. Désormais : la vérification montrée à
 * l'expéditeur rend un ticket signé, lié au compte, à l'opérateur et au
 * numéro ; l'initiation l'applique sans second appel ; sans ticket valable,
 * elle consulte elle-même, DÉCOMPTÉ dans le même plafond.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const rateLimit = require("express-rate-limit");

const T = require("../src/services/payoutRecipients/verificationTicket");
const gate = require("../src/services/payoutRecipients/recipientAccountGate");
const { verifyPayoutRecipient } = require("../src/services/payoutRecipients/recipientVerificationService");
const { consumeRecipientVerifyQuota } = require("../src/services/payoutRecipients/recipientVerifyQuota");
const { createRecipientVerifyLimiter, recipientVerifyKey } = require("../src/middleware/recipientVerifyLimiter");

const USER_ID = "64b0000000000000000000c1";
const OTHER_USER = "64b0000000000000000000c2";
const PHONE = "+2250700495952";
const OTHER_PHONE = "+2250700495953";
const NOW = Date.UTC(2026, 11, 13, 10, 0, 0);
const KEY = T.deriveTicketKey("secret-de-test-hmac");

const read = (rel) => fs.readFileSync(path.join(__dirname, "../src", rel), "utf8");
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

function silentLogger() {
  const calls = { info: [], warn: [], error: [] };
  const push = (level) => (message, meta) => calls[level].push({ message, meta });
  return { calls, info: push("info"), warn: push("warn"), error: push("error") };
}

function ticketFor(overrides = {}) {
  return T.issueTicket({
    key: KEY,
    userId: USER_ID,
    rail: "mobilemoney",
    provider: "orange",
    phoneE164: PHONE,
    outcome: "FOUND",
    now: NOW,
    ...overrides,
  });
}

function readFor(ticket, overrides = {}) {
  return T.readTicket({
    key: KEY,
    ticket,
    userId: USER_ID,
    rail: "mobilemoney",
    provider: "orange",
    phoneE164: PHONE,
    now: NOW + 1000,
    ...overrides,
  });
}

/* ========================================================================== */
/* 1. Le ticket : signé, lié, borné dans le temps, sans donnée personnelle    */
/* ========================================================================== */

test("ticket émis puis relu pour la même initiation ⇒ valable, même issue", () => {
  for (const outcome of ["FOUND", "NOT_FOUND", "UNSUPPORTED", "UNAVAILABLE"]) {
    const ticket = ticketFor({ outcome });
    assert.match(ticket, /^v1\.[A-Z_]+\.\d{13}\.[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(readFor(ticket), { valid: true, outcome });
  }
});

test("lié au compte, au rail, à l'opérateur et au numéro : tout autre ⇒ non retenu", () => {
  // B.5 : retirer un de ces champs de la signature fait échouer ce test.
  const ticket = ticketFor();
  for (const overrides of [
    { userId: OTHER_USER },
    { phoneE164: OTHER_PHONE },
    { provider: "mtn" },
    { rail: "card" },
  ]) {
    assert.deepEqual(readFor(ticket, overrides), { valid: false, reason: "TICKET_MISMATCH" }, JSON.stringify(overrides));
  }
});

test("falsification de l'issue ou de l'expiration ⇒ non retenu", () => {
  const ticket = ticketFor({ outcome: "NOT_FOUND" });
  const swapped = ticket.replace("v1.NOT_FOUND.", "v1.FOUND.");
  assert.deepEqual(readFor(swapped), { valid: false, reason: "TICKET_MISMATCH" });

  const [v, o, exp, mac] = ticket.split(".");
  const later = [v, o, String(Number(exp) + 60_000), mac].join(".");
  assert.deepEqual(readFor(later), { valid: false, reason: "TICKET_MISMATCH" });
});

test("15 minutes : expiré ⇒ non retenu ; expiration plus lointaine que la durée de vie ⇒ refusée", () => {
  // B.5 : sans contrôle d'expiration, un ticket d'hier vaudrait encore.
  const ticket = ticketFor();
  assert.deepEqual(readFor(ticket, { now: NOW + T.TICKET_TTL_MS + 1 }), { valid: false, reason: "TICKET_EXPIRED" });
  assert.equal(readFor(ticket, { now: NOW + T.TICKET_TTL_MS - 1 }).valid, true);

  const farFuture = ticketFor({ ttlMs: 24 * 60 * 60 * 1000 });
  assert.deepEqual(readFor(farFuture), { valid: false, reason: "TICKET_MALFORMED" });
});

test("formes invalides, absence, clé manquante", () => {
  for (const bad of ["x", "v2.FOUND.1765620000000.abc", `${ticketFor()}x`, 42, {}, "a".repeat(500)]) {
    assert.equal(readFor(bad).reason, "TICKET_MALFORMED", String(bad).slice(0, 20));
  }
  for (const absent of [undefined, null, ""]) assert.equal(readFor(absent).reason, "TICKET_ABSENT");

  assert.deepEqual(readFor(ticketFor(), { key: null }), { valid: false, reason: "TICKET_DISABLED" });
  assert.equal(ticketFor({ key: null }), null, "sans clé, aucun ticket émis");
  assert.equal(ticketFor({ outcome: "MAYBE" }), null, "issue inconnue : aucun ticket");
  assert.equal(ticketFor({ phoneE164: "0700495952" }), null, "numéro non E.164 : aucun ticket");
});

test("aucune donnée personnelle dans le ticket : ni numéro, ni compte", () => {
  const ticket = ticketFor();
  assert.doesNotMatch(ticket, /0700495952|2250700|64b0000000000000000000c1/);
});

test("clé dérivée (HKDF, étiquette dédiée) : autre secret ⇒ non retenu ; jamais le secret brut", () => {
  const otherKey = T.deriveTicketKey("autre-secret");
  assert.deepEqual(readFor(ticketFor(), { key: otherKey }), { valid: false, reason: "TICKET_MISMATCH" });
  assert.equal(T.deriveTicketKey(""), null);
  assert.equal(KEY.length, 32);
  assert.notDeepEqual(KEY, Buffer.from("secret-de-test-hmac", "utf8"));
  assert.deepEqual(T.deriveTicketKey("secret-de-test-hmac"), KEY, "déterministe : toutes les instances s'accordent");
});

test("issue d'une réponse : vérifié AVEC nom ⇒ FOUND ; sinon la raison ; forme inattendue ⇒ aucun ticket", () => {
  assert.equal(T.outcomeFromResponse({ verified: true, holderNameMasked: "AWA K." }), "FOUND");
  assert.equal(T.outcomeFromResponse({ verified: true }), null);
  assert.equal(T.outcomeFromResponse({ verified: false, reason: "NOT_FOUND" }), "NOT_FOUND");
  assert.equal(T.outcomeFromResponse({ verified: false, reason: "UNSUPPORTED" }), "UNSUPPORTED");
  assert.equal(T.outcomeFromResponse({ verified: false, reason: "UNAVAILABLE" }), "UNAVAILABLE");
  assert.equal(T.outcomeFromResponse({ verified: false, reason: "FOUND" }), null);
  assert.equal(T.outcomeFromResponse(null), null);
});

/* ========================================================================== */
/* 2. La route rend le ticket (mobile money seulement)                        */
/* ========================================================================== */

test("route : ticket lié à l'opérateur CANONIQUE et au numéro E.164, relu par l'initiation", async () => {
  const out = await verifyPayoutRecipient({
    user: { _id: USER_ID, mode: "sandbox" },
    body: { rail: "momo", provider: "orange_money", phone: "+225 07 00 49 59 52" },
    lookup: async () => ({ supported: true, outcome: "FOUND", holder: { firstName: "Awa", lastName: "Koné" } }),
    logger: silentLogger(),
    withTicket: true,
    ticketKey: KEY,
    now: NOW,
  });

  assert.equal(out.verified, true);
  assert.equal(typeof out.verificationTicket, "string");
  assert.deepEqual(readFor(out.verificationTicket), { valid: true, outcome: "FOUND" });
});

test("route : pas de ticket sans `withTicket`, sans clé, ni pour la carte", async () => {
  const base = {
    user: { _id: USER_ID, mode: "sandbox" },
    lookup: async () => ({ supported: false }),
    logger: silentLogger(),
    ticketKey: KEY,
    now: NOW,
  };
  const mm = { rail: "mobilemoney", provider: "orange", phone: PHONE };

  assert.equal((await verifyPayoutRecipient({ ...base, body: mm })).verificationTicket, undefined);
  assert.equal((await verifyPayoutRecipient({ ...base, body: mm, withTicket: true, ticketKey: null })).verificationTicket, undefined);
  assert.equal(
    (await verifyPayoutRecipient({ ...base, body: { rail: "card", provider: "visa_direct", phone: "+33612345678" }, withTicket: true }))
      .verificationTicket,
    undefined
  );
  // UNSUPPORTED en mobile money : ticket émis (l'initiation n'a pas à redemander).
  const unsupported = await verifyPayoutRecipient({ ...base, body: mm, withTicket: true });
  assert.deepEqual(readFor(unsupported.verificationTicket), { valid: true, outcome: "UNSUPPORTED" });
});

test("câblage : le contrôleur demande le ticket, le handler le transmet depuis le corps, le démarrage l'annonce", () => {
  assert.match(stripComments(read("controllers/payoutRecipientsController.js")), /withTicket: true/);
  assert.match(
    stripComments(read("services/transactions/handlers/initiateExternalTransactions.js")),
    /ticket: body\.recipientVerificationTicket/
  );
  assert.match(stripComments(read("server.js")), /describeTicketReadiness\(\)/);
  assert.match(T.describeTicketReadiness({ HMAC_SECRET: "x" }), /ACTIFS/);
  assert.match(T.describeTicketReadiness({ HMAC_SECRET: "" }), /⚠️ .*INACTIFS.*CONSÉQUENCE/);
});

/* ========================================================================== */
/* 3. L'initiation : ticket d'abord, puis consultation DÉCOMPTÉE              */
/* ========================================================================== */

function gateArgs(overrides = {}) {
  const calls = { verify: 0, quota: 0 };
  const logger = silentLogger();
  return {
    calls,
    logger,
    args: {
      operationType: "TRANSFER",
      isMobileMoneyPayout: true,
      senderUser: { _id: USER_ID, mode: "sandbox" },
      provider: "orange",
      phoneE164: PHONE,
      ticketKey: KEY,
      now: NOW + 1000,
      logger,
      verify: async () => {
        calls.verify += 1;
        return { verified: false, reason: "UNSUPPORTED" };
      },
      consumeQuota: async () => {
        calls.quota += 1;
        return { allowed: true, totalHits: 1 };
      },
      ...overrides,
    },
  };
}

test("ticket FOUND valable ⇒ aucun second appel à l'opérateur, aucun décompte", async () => {
  // B.5 : ignorer le ticket ferait revenir l'appel (et le délai) à l'initiation.
  const { args, calls } = gateArgs({ ticket: ticketFor() });
  const out = await gate.assertRecipientAccountExists(args);
  assert.deepEqual(out, { checked: true, outcome: "VERIFIED", source: "ticket" });
  assert.deepEqual(calls, { verify: 0, quota: 0 });
});

test("ticket NOT_FOUND valable ⇒ 422 RECIPIENT_ACCOUNT_NOT_FOUND, sans appel", async () => {
  const { args, calls } = gateArgs({ ticket: ticketFor({ outcome: "NOT_FOUND" }) });
  await assert.rejects(() => gate.assertRecipientAccountExists(args), { status: 422, code: "RECIPIENT_ACCOUNT_NOT_FOUND" });
  assert.deepEqual(calls, { verify: 0, quota: 0 });
});

test("opérateur écrit autrement à l'initiation (alias) : le ticket vaut toujours", async () => {
  const { args, calls } = gateArgs({ ticket: ticketFor(), provider: "orange_money" });
  const out = await gate.assertRecipientAccountExists(args);
  assert.equal(out.source, "ticket");
  assert.equal(calls.verify, 0);
});

test("ticket d'un autre numéro, falsifié ou expiré ⇒ nouvelle consultation, DÉCOMPTÉE, raison journalisée sans donnée", async () => {
  // B.5 : accepter un ticket sans le relire contre CETTE initiation laisserait passer un autre numéro.
  for (const [ticket, code] of [
    [ticketFor({ phoneE164: OTHER_PHONE, outcome: "FOUND" }), "TICKET_MISMATCH"],
    [ticketFor({ outcome: "NOT_FOUND" }).replace("v1.NOT_FOUND.", "v1.FOUND."), "TICKET_MISMATCH"],
    [ticketFor({ now: NOW - T.TICKET_TTL_MS - 5000 }), "TICKET_EXPIRED"],
  ]) {
    const { args, calls, logger } = gateArgs({ ticket });
    const out = await gate.assertRecipientAccountExists(args);
    assert.equal(out.checked, true);
    assert.equal(out.source, undefined);
    assert.deepEqual(calls, { verify: 1, quota: 1 });
    assert.deepEqual(logger.calls.info.map((c) => c.meta), [{ userId: USER_ID, code }]);
    assert.doesNotMatch(JSON.stringify(logger.calls), /0700495952|v1\.|Awa/);
  }
});

test("sans ticket : consultation décomptée ; plafond atteint ⇒ PAS de consultation, l'envoi continue par le lien", async () => {
  // B.5 : une consultation à l'initiation hors plafond rouvrirait l'énumération.
  const ok = gateArgs();
  await gate.assertRecipientAccountExists(ok.args);
  assert.deepEqual(ok.calls, { verify: 1, quota: 1 });

  const full = gateArgs({ consumeQuota: async () => ({ allowed: false, totalHits: 21 }) });
  const out = await gate.assertRecipientAccountExists(full.args);
  assert.deepEqual(out, { checked: false, outcome: "QUOTA_EXCEEDED" });
  assert.equal(full.calls.verify, 0);
  assert.equal(full.logger.calls.warn[0].meta.code, "RECIPIENT_VERIFY_RATE_LIMITED");

  const broken = gateArgs({
    consumeQuota: async () => {
      throw Object.assign(new Error("redis down"), { code: "ECONNREFUSED" });
    },
  });
  const out2 = await gate.assertRecipientAccountExists(broken.args);
  assert.deepEqual(out2, { checked: false, outcome: "QUOTA_ERROR" });
  assert.equal(broken.calls.verify, 0, "compteur illisible : pas de consultation (aucune énumération)");
});

test("retrait vers soi et carte : ni ticket ni décompte ni consultation", async () => {
  for (const overrides of [{ operationType: "WITHDRAW" }, { isMobileMoneyPayout: false }]) {
    const { args, calls } = gateArgs({ ...overrides, ticket: ticketFor({ outcome: "NOT_FOUND" }) });
    const out = await gate.assertRecipientAccountExists(args);
    assert.deepEqual(out, { checked: false, outcome: "NOT_APPLICABLE" });
    assert.deepEqual(calls, { verify: 0, quota: 0 });
  }
});

/* ========================================================================== */
/* 4. Un seul compteur : route et initiation                                  */
/* ========================================================================== */

test("même magasin, même clé que la route : 20 consultations, la 21e est refusée", async () => {
  const store = new rateLimit.MemoryStore();
  createRecipientVerifyLimiter({ store }); // initialise le magasin, comme au démarrage

  const results = [];
  for (let i = 0; i < 21; i += 1) results.push(await consumeRecipientVerifyQuota(USER_ID, { store }));

  assert.equal(results.filter((r) => r.allowed).length, 20);
  assert.equal(results[20].allowed, false);

  // La route décompte sous la MÊME clé : son prochain appel voit 22.
  const next = await store.increment(recipientVerifyKey({ user: { _id: USER_ID } }));
  assert.equal(next.totalHits, 22);
  if (typeof store.shutdown === "function") store.shutdown();
});

test("décompte sans compte ⇒ erreur (jamais un compteur anonyme)", async () => {
  await assert.rejects(() => consumeRecipientVerifyQuota("", { store: { increment: async () => ({ totalHits: 1 }) } }));
});
