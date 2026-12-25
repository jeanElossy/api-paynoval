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
const { readProviderVerdict, submissionOf, verdictOf } = require("../src/services/transactions/providerVerdict");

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
const RESERVED = { entries: legs("RESERVE") };
const ledger = (...types) => ({ entries: ["RESERVE", ...types].flatMap((type) => legs(type)) });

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
    "déjà rendue au grand livre": [closed(), ledger("RESERVE_RELEASE"), "LEDGER_SEQUEL"],
    "déjà capturée au grand livre": [closed(), ledger("RESERVE_CAPTURE"), "LEDGER_SEQUEL"],
    "réservation introuvable": [closed(), { entries: [] }, "NO_RESERVE_ENTRY"],
    "montant différent au grand livre": [closed(), { entries: legs("RESERVE", 3500) }, "AMOUNT_MISMATCH"],
    "fonds capturés": [closed({ fundsCaptured: true }), RESERVED, "FUNDS_MOVED"],
    "bénéficiaire crédité": [closed({ beneficiaryCredited: true }), RESERVED, "FUNDS_MOVED"],
    "réserve déjà rendue": [closed({ reserveReleased: true }), RESERVED, "RETURNED"],
    "transaction vide": [{}, {}, "NOTHING_HELD"],
  };
  for (const [name, [tx, facts, code]] of Object.entries(doubts)) {
    const decision = decideStuckReserve(tx, facts);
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

/* ------------------------ Envoi parti chez le prestataire ------------------------ */

const sent = (fields, response) =>
  closed({
    mode: "live",
    flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
    reference: "PNV-EXT-1",
    metadata: { execution: { submittedAt: "2026-12-15T16:15:00Z", providerResponse: { ok: true, uncertain: false, ...response } } },
    ...fields,
  });
const order = (canonicalStatus, clientReference = "PNV-EXT-1") => ({ canonicalStatus, clientReference });
const found = (...orders) => ({ outcome: "ok", found: true, ...(orders.length > 1 ? { multiple: true, objects: orders } : { object: orders[0] }) });

test("un envoi parti ne se rend jamais sans la réponse du prestataire", () => {
  assert.equal(decideStuckReserve(sent(), RESERVED).action, "verify");
  assert.equal(decideStuckReserve(sent({ metadata: { execution: { inFlight: true, startedAt: "2026-12-25T10:00:00Z" } } }), RESERVED).action, "verify", "arrêt pendant l'appel");
  // Personne à qui poser la question : ancien prestataire, simulation, carte.
  const cannotAsk = [sent({}, { uncertain: undefined }), sent({ mode: "sandbox" }), sent({ flow: "PAYNOVAL_TO_CARD_PAYOUT" }), sent({ reference: null })];
  for (const tx of cannotAsk) assert.equal(decideStuckReserve(tx, RESERVED).code, "PROVIDER_UNCONFIRMED");

  for (const verdict of ["NOT_SENT", "REFUSED"]) assert.equal(decideStuckReserve(sent(), RESERVED, verdict).action, "release", verdict);
  for (const verdict of ["PAID", "PENDING", "UNREACHABLE", "UNCLEAR", "AUTRE"]) {
    const decision = decideStuckReserve(sent(), RESERVED, verdict);
    assert.deepEqual([decision.action, decision.code], ["review", `PROVIDER_${verdict}`]);
  }
  // Le verdict ne remplace aucun autre contrôle.
  assert.equal(decideStuckReserve(sent(), ledger("RESERVE_CAPTURE"), "NOT_SENT").code, "LEDGER_SEQUEL");
});

test("un envoi simulé par nos anciens adaptateurs n'est jamais parti ⇒ à rendre", () => {
  const orange = { uncertain: undefined, message: "Orange mock payout accepted" };
  assert.equal(decideStuckReserve(sent({ providerReference: "ORANGE_PAYOUT_1_ab" }, orange), RESERVED).action, "release");
  for (const message of ["Orange payout accepted", "orange mock payout accepted", "xOrange mock payout accepted", null]) {
    assert.equal(decideStuckReserve(sent({}, { uncertain: undefined, message }), RESERVED).action, "review", String(message));
  }
  assert.equal(decideStuckReserve(sent({}, { mock: true }), RESERVED).action, "release", "marque écrite par l'exécuteur");
  assert.equal(decideStuckReserve(sent({}, { mock: false }), RESERVED).action, "verify");
});

/** Un envoi créé avant le 24 décembre 2026 : l'app a fourni la référence, Tx-Core l'a recopiée. */
const unsent = (createdAt, fields) => closed({ mode: "live", flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", reference: "PNV-EXT-1", providerReference: "PNV-EXT-1", createdAt, ...fields });

test("notre propre référence recopiée ne prouve aucun envoi", () => {
  const NOVEMBER = "2026-11-25T01:03:00Z";
  const DECEMBER = "2026-12-15T16:15:00Z";

  // Aucun prestataire réel n'existait en novembre.
  assert.equal(decideStuckReserve(unsent(NOVEMBER), RESERVED).action, "release");
  // Depuis Monerails, l'absence de trace ne suffit pas : on lui demande.
  assert.equal(decideStuckReserve(unsent(DECEMBER), RESERVED).action, "verify");
  assert.equal(decideStuckReserve(unsent(DECEMBER), RESERVED, "PAID").code, "PROVIDER_PAID");
  assert.equal(decideStuckReserve(unsent(undefined), RESERVED).action, "verify", "date absente");
  // Le destinataire n'a jamais accepté : l'envoi n'a pas pu partir.
  assert.equal(decideStuckReserve(unsent(DECEMBER), { ...RESERVED, claimed: false }).action, "release");
  assert.equal(decideStuckReserve(unsent(DECEMBER), { ...RESERVED, claimed: true }).action, "verify");
  // Une trace d'envoi l'emporte toujours sur ces preuves.
  for (const trace of [{ providerReference: "po_1" }, { metadata: { execution: { submittedAt: NOVEMBER } } }]) {
    assert.equal(decideStuckReserve(unsent(NOVEMBER, trace), { ...RESERVED, claimed: false }).code, "PROVIDER_UNCONFIRMED", JSON.stringify(trace));
  }
});

test("le vrai exécuteur, avec le vrai adaptateur Monerails, écrit bien la marque que nous lisons", async (t) => {
  const axios = require("axios");
  const saved = { request: axios.request, key: process.env.MONERAILS_API_KEY };
  t.after(() => {
    axios.request = saved.request;
    if (saved.key === undefined) delete process.env.MONERAILS_API_KEY;
    else process.env.MONERAILS_API_KEY = saved.key;
  });
  process.env.MONERAILS_API_KEY = "mr_test_essaiessaiessai";
  axios.request = async () => ({ status: 201, headers: {}, data: { id: "po_1", object: "payout", status: "pending", livemode: false, amount: 5000, currency: "XOF", client_reference: "PNV-EXT-1" } });

  const { executeMobileMoneyPayout } = require("../src/services/transactions/providers/mobilemoneyExecutor");
  const transaction = {
    _id: "64f1a2b3c4d5e6f7a8b9c0d1", mode: "live", flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", provider: "wave", reference: "PNV-EXT-1",
    amountTarget: 5000, currencyTarget: "XOF", country: "CI",
    metadata: { externalRecipient: { phoneNumber: "+2250700000001", operator: "wave", recipientName: "Awa Test" } },
  };
  const result = await executeMobileMoneyPayout({ req: {}, transaction });
  assert.deepEqual([result.ok, result.mock, result.uncertain, result.providerReference], [true, false, false, "po_1"]);
});

test("lecture chez le prestataire : seul un échec net, ou l'absence d'ordre, vaut « pas payé »", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const cases = [
    ["REFUSED", sent(), found(order("failed"))],
    ["REFUSED", sent(), found(order("failed"), order("failed"))],
    ["PAID", sent(), found(order("completed"))],
    ["PAID", sent(), found(order("failed"), order("completed"))],
    ["PENDING", sent(), found(order("processing"))],
    ["PENDING", sent(), found(order("failed"), order("pending"))],
    ["UNCLEAR", sent(), found(order("failed", "PNV-AUTRE"))],
    ["UNCLEAR", sent(), { outcome: "ok", found: true, multiple: true, objects: [] }],
    ["NOT_SENT", sent(), { outcome: "ok", found: false }],
    ["UNCLEAR", sent({ providerReference: "po_1" }), { outcome: "ok", found: false }],
    ["UNREACHABLE", sent(), { outcome: "refused", code: "not_found" }],
    ["UNREACHABLE", sent(), { outcome: "uncertain" }],
    ["UNREACHABLE", sent(), null],
  ];
  for (const [expected, tx, read] of cases) assert.equal(verdictOf(tx, read, now), expected, JSON.stringify(read));

  // Un ordre tout juste parti peut ne pas être visible encore.
  const justSent = Date.parse("2026-12-15T16:20:00Z");
  assert.equal(verdictOf(sent(), { outcome: "ok", found: false }, justSent), "PENDING");
  assert.equal(verdictOf(sent({ metadata: { execution: { providerResponse: {} } } }), { outcome: "ok", found: false }, now), "PENDING", "date illisible");
  // Référence recopiée : ce n'est pas un numéro d'ordre du prestataire.
  assert.equal(verdictOf(unsent("2026-12-15T16:15:00Z"), { outcome: "ok", found: false }, now), "NOT_SENT");
  assert.equal(verdictOf(unsent("2026-12-25T11:55:00Z"), { outcome: "ok", found: false }, now), "PENDING");

});

test("la question porte sur NOTRE référence ; panne ou silence ⇒ jamais un feu vert", async () => {
  const asked = [];
  const answer = (read) => async (args) => (asked.push(args), read);
  assert.equal(await readProviderVerdict(sent({ providerReference: "po_1" }), { retrieve: answer(found(order("failed"))) }), "REFUSED");
  assert.deepEqual(asked, [{ kind: "payout", reference: "PNV-EXT-1" }]);

  assert.equal(await readProviderVerdict(sent(), { retrieve: async () => { throw new Error("clé absente"); } }), "UNREACHABLE");
  assert.equal(await readProviderVerdict(sent(), { retrieve: () => new Promise(() => {}), timeoutMs: 5 }), "UNREACHABLE");
});

test("une réponse ne vaut que pour l'envoi sur lequel elle porte", () => {
  assert.notEqual(submissionOf(sent()), submissionOf(sent({ providerReference: "po_2" })));
  assert.notEqual(submissionOf(sent()), submissionOf(null));
});

test("avec le vrai adaptateur Monerails : ses champs sont ceux que le verdict lit", async () => {
  const { createMonerailsAdapter } = require("../src/providers/mobilemoney/monerailsAdapter");
  const ask = (orders, outcome = "ok") => {
    const client = { listPayoutsByReference: async () => ({ outcome, data: { data: orders } }) };
    const { retrieve } = createMonerailsAdapter({ getClient: () => ({ client, cfg: {} }) });
    return readProviderVerdict(sent(), { retrieve });
  };
  const payout = (status) => ({ id: "po_1", object: "payout", status, amount: 50000, currency: "XOF", client_reference: "PNV-EXT-1" });
  assert.equal(await ask([payout("failed")]), "REFUSED");
  assert.equal(await ask([payout("succeeded")]), "PAID");
  assert.equal(await ask([payout("processing")]), "PENDING");
  assert.equal(await ask([]), "NOT_SENT");
  assert.equal(await ask([], "refused"), "UNREACHABLE");
});
