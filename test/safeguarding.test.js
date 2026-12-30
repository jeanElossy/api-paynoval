"use strict";

/** Protection des fonds clients : on ne dit « couvert » que preuve en main. */
const test = require("node:test");
const assert = require("node:assert/strict");

const { alertOf, dayState, deadlineOf, isBusinessDay, readBalance } = require("../src/services/safeguarding/safeguardingRules");
const { createSafeguardingService } = require("../src/services/safeguarding/safeguardingService");

const DAY = "2026-12-30"; // mercredi
const at = (iso) => new Date(iso);
const account = (id, over = {}) => ({ _id: id, currency: "XOF", status: "active", decidedBy: { at: at("2026-12-01T00:00:00Z") }, closedBy: null, ...over });
const statement = (id, balance, status = "confirmed") => ({ account: id, day: DAY, currency: "XOF", balance, status });
const state = (over = {}) => dayState({
  snapshot: { day: DAY, currency: "XOF", owed: "1000000", unreadable: 0, ...over.snapshot },
  accounts: over.accounts || [account("a")],
  statements: over.statements || [],
  gaps: over.gaps || [],
  now: over.now || at("2026-12-31T09:00:00Z"),
});

test("l'échéance est la fin du jour ouvrable suivant", () => {
  assert.equal(deadlineOf("2026-12-30").toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(deadlineOf("2027-01-01").toISOString(), "2027-01-05T00:00:00.000Z");
  assert.equal(isBusinessDay("2027-01-02"), false);
});

test("couvert, au franc près", () => {
  assert.equal(state({ statements: [statement("a", "1000000")] }).state, "covered");
  const short = state({ statements: [statement("a", "999999")] });
  assert.deepEqual([short.state, short.difference], ["short", "-1"]);
  assert.equal(state({ statements: [statement("a", "999999")], gaps: [{ day: DAY, currency: "XOF" }] }).state, "short_explained");
});

test("deux comptes s'additionnent, sans arrondi flottant", () => {
  const out = state({ snapshot: { currency: "CAD", owed: "0.3" }, accounts: [account("a", { currency: "CAD" }), account("b", { currency: "CAD" })], statements: [statement("a", "0.1"), statement("b", "0.2")] });
  assert.deepEqual([out.state, out.held], ["covered", "0.3"]);
});

test("un relevé absent, non confirmé ou un total incomplet ne disent jamais « couvert »", () => {
  assert.equal(state().state, "to_enter");
  assert.equal(state({ statements: [statement("a", "9000000", "entered")] }).state, "to_confirm");
  assert.equal(state({ statements: [statement("a", "9000000", "rejected")] }).state, "to_enter");
  assert.equal(state({ accounts: [account("a"), account("b")], statements: [statement("a", "9000000")] }).state, "to_enter");
  assert.equal(state({ snapshot: { unreadable: 1 }, statements: [statement("a", "9000000")] }).state, "unreadable");
  assert.equal(state({ accounts: [] }).state, "no_account");
});

test("un compte ne compte que pendant sa vie", () => {
  assert.equal(state({ accounts: [account("a", { decidedBy: { at: at("2026-12-31T08:00:00Z") } })] }).state, "no_account");
  assert.equal(state({ accounts: [account("a", { status: "proposed" })] }).state, "no_account");
  const closedLater = account("a", { status: "closed", closedBy: { at: at("2026-12-31T08:00:00Z") } });
  assert.equal(state({ accounts: [closedLater] }).state, "to_enter");
  assert.equal(state({ accounts: [account("a", { status: "closed", closedBy: { at: at("2026-12-30T08:00:00Z") } })] }).state, "no_account");
});

test("le week-end ne réclame pas de relevé, mais un manque s'y voit", () => {
  const day = "2027-01-02";
  assert.equal(state({ snapshot: { day } }).state, "not_required");
  assert.equal(state({ snapshot: { day }, statements: [{ ...statement("a", "1"), day }] }).state, "short");
});

test("alerte : manque ou total illisible tout de suite, relevé en retard ensuite", () => {
  const alert = (over) => alertOf({ day: DAY, currency: "XOF", ...state(over) })?.severity || null;
  assert.equal(alert({ statements: [statement("a", "1")] }), "critical");
  assert.equal(alert({ snapshot: { unreadable: 2 } }), "critical");
  assert.equal(alert({}), null);
  assert.equal(alert({ now: at("2027-01-01T00:00:00Z") }), "warning");
  assert.equal(alert({ statements: [statement("a", "1000000")], now: at("2027-02-01T00:00:00Z") }), null);
});

test("un solde saisi est refusé au moindre doute", () => {
  for (const bad of ["", "1 000", "1,5", "-5", "1e6", "12.5", 1000, null, { $gt: 0 }]) assert.equal(readBalance(bad, 0), null);
  assert.equal(readBalance("1000000", 0), "1000000");
  assert.equal(readBalance("12.50", 2), "12.50");
  assert.equal(readBalance("12.505", 2), null);
});

test("qui propose un compte ou saisit un solde ne le valide jamais", async () => {
  const filters = [];
  const model = { findOneAndUpdate: async (filter) => { filters.push(filter); return null; } };
  const service = createSafeguardingService({ models: { Account: model, Statement: model, Day: {}, Gap: {} }, readOwed: async () => ({}), now: () => at("2026-12-31T09:00:00Z") });
  const actor = { staffId: "agent-1" };
  await assert.rejects(service.decideAccount({ id: "a", decision: "approve", actor }), { code: "SECOND_PERSON_REQUIRED" });
  await assert.rejects(service.decideStatement({ id: "s", decision: "confirm", actor }), { code: "SECOND_PERSON_REQUIRED" });
  assert.deepEqual(filters[0]["proposedBy.staffId"], { $ne: "agent-1" });
  assert.deepEqual(filters[1]["enteredBy.staffId"], { $ne: "agent-1" });
});
