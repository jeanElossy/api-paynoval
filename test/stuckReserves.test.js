"use strict";

/**
 * Réserves bloquées : ce que le contrôle signale, et ce que l'outil accepte de
 * rendre. Aucune connexion.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { stuckReservationQuery } = require("../src/services/reconciliation/transactionReconciliationService");
const { AUTO_CANCELLABLE_STATUSES } = require("../src/services/transactions/shared/autoCancelPolicy");
const { decideStuckReserve } = require("../src/services/transactions/stuckReserveRepair");
const { statusLabel } = require("../src/services/metrics");
const AMLLog = require("../src/models/AMLLog");

const NOW = new Date("2026-12-25T12:00:00Z");
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600 * 1000);

/** Évalue les seuls opérateurs employés par la requête. */
function matches(doc, query) {
  return Object.entries(query).every(([key, expected]) => {
    if (key === "$or") return expected.some((q) => matches(doc, q));
    if (key === "$and") return true; // filtre de simulation : couvert ailleurs
    const value = doc[key];
    if (expected === null) return value == null;
    if (typeof expected !== "object") return value === expected;
    return Object.entries(expected).every(([op, operand]) => {
      if (op === "$ne") return value !== operand;
      if (op === "$in") return operand.includes(value);
      if (op === "$nin") return !operand.includes(value);
      if (op === "$lt") return value != null && value < operand;
      throw new Error(`opérateur non prévu : ${op}`);
    });
  });
}

const stuck = (fields) =>
  matches({ fundsReserved: true, fundsReservedAt: hoursAgo(72), createdAt: hoursAgo(72), ...fields }, stuckReservationQuery(NOW));

test("un envoi en attente avant son échéance n'est PAS bloqué, même après 3 jours", () => {
  for (const status of AUTO_CANCELLABLE_STATUSES) {
    assert.equal(stuck({ status, autoCancelAt: hoursAgo(-96) }), false, status);
  }
});

test("échéance dépassée et argent toujours réservé ⇒ bloqué, avec une heure de marge", () => {
  assert.equal(stuck({ status: "pending", autoCancelAt: hoursAgo(2) }), true);
  assert.equal(stuck({ status: "pending", autoCancelAt: hoursAgo(0.5) }), false);
});

test("sans échéance écrite : la règle des 7 jours", () => {
  assert.equal(stuck({ status: "pending", createdAt: hoursAgo(100) }), false);
  assert.equal(stuck({ status: "pending", createdAt: hoursAgo(8 * 24) }), true);
});

test("une opération close ou en cours garde le délai de 24 h", () => {
  for (const status of ["failed", "cancelled", "processing"]) {
    assert.equal(stuck({ status }), true, status);
    assert.equal(stuck({ status, fundsReservedAt: hoursAgo(5) }), false, status);
  }
});

test("argent rendu, capturé, ou opération terminée ⇒ rien à signaler", () => {
  assert.equal(stuck({ status: "failed", reserveReleased: true }), false);
  assert.equal(stuck({ status: "failed", fundsCaptured: true }), false);
  assert.equal(stuck({ status: "completed" }), false);
});

const closed = (fields) => ({ status: "cancelled", fundsReserved: true, amount: 4000, ...fields });

/** Écritures en partie double d'un type donné, comme au grand livre. */
const legs = (entryType, amount = 4000) => ["DEBIT", "CREDIT"].map((direction) => ({ entryType, direction, amount }));
const RESERVED = legs("RESERVE");

test("fermée sans être partie chez le prestataire, réservation seule au grand livre ⇒ à rendre", () => {
  for (const status of ["failed", "cancelled"]) {
    assert.equal(decideStuckReserve(closed({ status }), RESERVED).action, "release", status);
  }
});

test("refus écrit du prestataire ⇒ à rendre", () => {
  const metadata = { execution: { submittedAt: "2026-12-01", providerResponse: { ok: false } } };
  assert.equal(decideStuckReserve(closed({ status: "failed", metadata }), RESERVED).action, "release");
});

test("le moindre doute ⇒ à examiner, jamais rendu", () => {
  const doubts = {
    "statut ouvert": [closed({ status: "pending" }), RESERVED, "STILL_OPEN"],
    "en cours chez le prestataire": [closed({ status: "processing" }), RESERVED, "STILL_OPEN"],
    "parti, sans réponse écrite": [closed({ metadata: { execution: { submittedAt: "2026-12-01" } } }), RESERVED, "PROVIDER_UNCONFIRMED"],
    "envoi en vol": [closed({ metadata: { execution: { inFlight: true } } }), RESERVED, "PROVIDER_UNCONFIRMED"],
    "référence prestataire": [closed({ providerReference: "abc" }), RESERVED, "PROVIDER_UNCONFIRMED"],
    "accepté par le prestataire": [closed({ metadata: { execution: { submittedAt: "x", providerResponse: { ok: true } } } }), RESERVED, "PROVIDER_UNCONFIRMED"],
    "déjà rendue au grand livre": [closed(), [...RESERVED, ...legs("RESERVE_RELEASE")], "LEDGER_SEQUEL"],
    "déjà capturée au grand livre": [closed(), [...RESERVED, ...legs("RESERVE_CAPTURE")], "LEDGER_SEQUEL"],
    "réservation introuvable": [closed(), [], "NO_RESERVE_ENTRY"],
    "montant différent au grand livre": [closed(), legs("RESERVE", 3500), "AMOUNT_MISMATCH"],
    "fonds capturés": [closed({ fundsCaptured: true }), RESERVED, "FUNDS_MOVED"],
    "bénéficiaire crédité": [closed({ beneficiaryCredited: true }), RESERVED, "FUNDS_MOVED"],
    "réserve déjà rendue": [closed({ reserveReleased: true }), RESERVED, "RETURNED"],
    "transaction vide": [{}, [], "NOTHING_HELD"],
  };
  for (const [name, [tx, entries, code]] of Object.entries(doubts)) {
    const decision = decideStuckReserve(tx, entries);
    assert.equal(decision.action, "review", name);
    assert.equal(decision.code, code, name);
    assert.ok(decision.reason, name);
  }
});

test("la trace d'audit de la réparation est un type connu du journal", () => {
  assert.ok(AMLLog.schema.path("type").enumValues.includes("reserve_repair"));
});

test("une maintenance prévue ne compte pas comme une panne", () => {
  const res = (statusCode, refusal) => ({ statusCode, getHeader: () => refusal });
  assert.equal(statusLabel(res(503, "MAINTENANCE_ACTIVE")), "503_planned");
  assert.equal(statusLabel(res(503, "SERVICE_STATUS_UNAVAILABLE")), "503");
  assert.equal(statusLabel(res(503)), "503");
  assert.equal(statusLabel({ statusCode: 200 }), "200");
});
