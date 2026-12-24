"use strict";

/**
 * The error handler exposes a machine-readable `code` on client errors.
 *
 * The mobile app refreshes the session and replays a request on a session 401.
 * Tx-Core ALSO answers 401 to a wrong security answer on /transactions/confirm;
 * without a code the app replayed it after a refresh, burning a second
 * attempt of the recipient's quota. This test calls the real handler.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const createError = require("http-errors");
const fs = require("node:fs");
const path = require("node:path");

const errorHandler = require("../src/middleware/errorHandler");

function run(err) {
  let statusCode = null;
  let body = null;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  errorHandler(err, { originalUrl: "/api/v1/transactions/confirm", method: "POST" }, res, () => {});
  return { statusCode, body };
}

test("a business 401 carries its code", () => {
  const { statusCode, body } = run(
    createError(401, "Réponse incorrecte.", { code: "SECURITY_ANSWER_INVALID" })
  );
  assert.equal(statusCode, 401);
  assert.equal(body.code, "SECURITY_ANSWER_INVALID");
});

test("a 500 never exposes a system error code", () => {
  const err = new Error("connect ECONNREFUSED");
  err.code = "ECONNREFUSED";
  const { statusCode, body } = run(err);
  assert.equal(statusCode, 500);
  assert.equal(body.code, undefined);
});

test("a business 503 carries its code, so the app can tell it from an unknown outcome", () => {
  const err = new Error("Vérification du code indisponible, réessayez.");
  err.status = 503;
  err.code = "PROMO_UNAVAILABLE";
  const { statusCode, body } = run(err);
  assert.equal(statusCode, 503);
  assert.equal(body.code, "PROMO_UNAVAILABLE");
});

test("a 503 never exposes a system error code", () => {
  const err = new Error("connect ETIMEDOUT");
  err.status = 503;
  err.code = "ETIMEDOUT";
  assert.equal(run(err).body.code, undefined);
});

test("a 502 keeps its code to itself: only 503 is a status the client acts on", () => {
  const err = new Error("Service pricing indisponible");
  err.status = 502;
  err.code = "PRICING_UPSTREAM_DOWN";
  assert.equal(run(err).body.code, undefined);
});

test("an http-errors 503 stays unexposed", () => {
  assert.equal(run(createError(503, "down", { code: "SOME_INTERNAL" })).body.code, undefined);
});

test("a system-looking code is not exposed even on a 4xx", () => {
  const err = createError(400, "bad");
  err.code = "ENOENT";
  assert.equal(run(err).body.code, undefined);
});

test("confirm tags every wrong answer with SECURITY_ANSWER_INVALID", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "services", "transactions", "handlers", "confirmTransaction.js"),
    "utf8"
  );
  const wrongAnswers = [...source.matchAll(/createError\(\s*401,\s*[`"]Réponse incorrecte[\s\S]*?\)\s*;/g)];
  assert.ok(wrongAnswers.length >= 2, `found ${wrongAnswers.length}`);
  for (const [call] of wrongAnswers) {
    assert.match(call, /SECURITY_ANSWER_INVALID/);
  }
});

/**
 * Essais restants et fin du blocage, À PART du texte (2026-12-22). Le nombre
 * d'essais n'existait que dans le message français : un client anglophone le
 * lisait en français. L'app compose désormais sa phrase dans sa langue.
 */
const confirmSource = () =>
  fs.readFileSync(
    path.join(__dirname, "..", "src", "services", "transactions", "handlers", "confirmTransaction.js"),
    "utf8"
  );

test("a wrong answer carries the attempts left as a number", () => {
  const { statusCode, body } = run(
    createError(401, "Réponse incorrecte. Il vous reste 3 essai(s).", { code: "SECURITY_ANSWER_INVALID", attemptsLeft: 3 })
  );
  assert.equal(statusCode, 401);
  assert.equal(body.code, "SECURITY_ANSWER_INVALID");
  assert.equal(body.attemptsLeft, 3);
});

test("a lock carries its end as an ISO date, nothing else", () => {
  const until = new Date("2026-12-22T15:40:00.000Z");
  const { statusCode, body } = run(
    createError(423, "Transaction bloquée.", { code: "TRANSACTION_LOCKED", lockedUntil: until, attemptsLeft: 0 })
  );
  assert.equal(statusCode, 423);
  assert.equal(body.code, "TRANSACTION_LOCKED");
  assert.equal(body.lockedUntil, "2026-12-22T15:40:00.000Z");
  assert.equal(body.attemptsLeft, 0);
});

test("an unreadable lock end is never sent", () => {
  const { body } = run(createError(423, "Transaction bloquée.", { code: "TRANSACTION_LOCKED", lockedUntil: new Date("x") }));
  assert.equal(body.lockedUntil, undefined);
  assert.equal(run(createError(423, "x", { lockedUntil: "demain" })).body.lockedUntil, undefined);
});

test("confirm: the counted wrong answer sends the attempts left", () => {
  const src = confirmSource();
  const start = src.indexOf("async function rejectAttempt(");
  assert.ok(start > -1);
  const body = src.slice(start, src.indexOf("\n}\n", start));
  assert.match(body, /code: "SECURITY_ANSWER_INVALID",\s*attemptsLeft: plan\.attemptsLeft/);
  assert.match(body, /code: "TRANSACTION_LOCKED",\s*lockedUntil: plan\.lockedUntil,\s*attemptsLeft: 0/);
});

test("confirm: every 423 and 410 carries its code", () => {
  const src = confirmSource();
  const locks = [...src.matchAll(/createError\(\s*423,[\s\S]*?\)\s*;/g)].map((m) => m[0]);
  assert.ok(locks.length >= 2, `found ${locks.length}`);
  for (const call of locks) assert.match(call, /code: "TRANSACTION_(LOCKED|ATTEMPTS_EXHAUSTED)",\s*lockedUntil/);
  const gone = [...src.matchAll(/createError\(\s*410,[\s\S]*?\)\s*;/g)].map((m) => m[0]);
  assert.ok(gone.length >= 2, `found ${gone.length}`);
  for (const call of gone) assert.match(call, /code: "TRANSACTION_(EXPIRED|NOT_CONFIRMABLE)"/);
});
