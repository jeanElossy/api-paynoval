"use strict";

/**
 * ESSAIS COMPTÉS AVANT D'ÊTRE JUGÉS (2026-12-24)
 *
 * Défaut couvert : cent requêtes parallèles lisaient le même compteur et
 * obtenaient cent réponses ; et une transaction bloquée le restait à jamais.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  BLOCKS,
  MAX_TOTAL_ATTEMPTS,
  planAttempt,
  reserveAttemptUpdate,
} = require("../src/services/transactions/shared/confirmAttempts");
const { canTransition } = require("../src/services/transactionStateMachine");

const NOW = new Date("2026-12-24T12:00:00.000Z");
const minutes = (n) => new Date(NOW.getTime() + n * 60_000);

/** Base minimale : une mise à jour conditionnelle, comme `findOneAndUpdate`. */
function store(doc) {
  return {
    doc,
    reserve(snapshot, now = NOW) {
      const plan = planAttempt(snapshot, now);
      if (plan.blocked) return plan;
      const { filter, update } = reserveAttemptUpdate(snapshot, plan, now);
      const count = filter.attemptCount;
      const okCount = typeof count === "object" ? count.$in.includes(doc.attemptCount ?? null) : doc.attemptCount === count;
      if (doc.status !== filter.status || !okCount) return null;
      Object.assign(doc, update.$set);
      return plan;
    },
  };
}

test("cent requêtes parallèles sur le même état : un seul essai est accordé", () => {
  const db = store({ _id: "t", status: "pending", attemptCount: 0 });
  const snapshot = { ...db.doc };
  const granted = Array.from({ length: 100 }, () => db.reserve(snapshot)).filter(Boolean);
  assert.equal(granted.length, 1);
  assert.equal(db.doc.attemptCount, 1);
});

test("une transaction sans compteur enregistré commence à zéro", () => {
  const db = store({ _id: "t", status: "pending" });
  assert.equal(db.reserve({ ...db.doc }).next, 1);
});

test("le cinquième essai pose le délai avant d'être jugé", () => {
  const plan = planAttempt({ status: "pending", attemptCount: 4 }, NOW);
  assert.equal(plan.attemptsLeft, 0);
  assert.equal(plan.lockedUntil.getTime(), minutes(10).getTime());
  assert.equal(planAttempt({ status: "pending", attemptCount: 1 }, NOW).attemptsLeft, 3);
});

test("bloquée pendant le délai, rouverte ensuite, puis close pour de bon", () => {
  const locked = { _id: "t", status: "locked", attemptCount: 5, lockedUntil: minutes(10) };
  assert.equal(planAttempt(locked, minutes(9)).blocked, BLOCKS.LOCKED);

  const db = store({ ...locked });
  assert.equal(db.reserve({ ...db.doc }, minutes(11)).next, 6);
  assert.equal(db.doc.status, "pending");
  assert.equal(canTransition("locked", "pending"), true);

  assert.equal(planAttempt({ status: "locked", attemptCount: MAX_TOTAL_ATTEMPTS }, minutes(60)).blocked, BLOCKS.EXHAUSTED);
});
