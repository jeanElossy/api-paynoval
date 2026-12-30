"use strict";

/** Transferts par lien vus par l'équipe : l'état dit vrai, rien de secret ne sort. */

const test = require("node:test");
const assert = require("node:assert/strict");

const { FILTERS, listClaimsForStaff, staffView } = require("../src/services/transferClaims/claimStaffList");

const NOW = Date.parse("2026-12-30T12:00:00Z");
const MIN = 60 * 1000;

const claim = (over = {}) => ({
  transaction: "t1", sender: "s1", mode: "live", status: "open", createdAt: new Date(NOW - 10 * MIN), expiresAt: new Date(NOW + 100 * MIN),
  linkSmsSentAt: new Date(NOW - 9 * MIN), recipientPhoneE164: "+2250700000001", recipientPhoneLast4: "0001",
  tokenHash: "EMPREINTE", linkCodeHash: "CODE", otpHash: "OTP", ...over,
});
const tx = (over = {}) => ({
  _id: "t1", reference: "PNV1", status: "pending", flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", senderName: "Awa", amountTarget: "10000", currencyTarget: "XOF",
  securityQuestion: "Couleur ?", ...over,
});
const stateOf = (claimOver, txOver) => staffView({ claim: claim(claimOver), tx: tx(txOver), now: NOW }).state;

test("l'état affiché suit le lien ET la transaction", () => {
  assert.equal(stateOf(), "waiting");
  assert.equal(stateOf({ linkSmsFailedAt: new Date() }), "not_sent");
  assert.equal(stateOf({ linkSmsSentAt: null }), "not_sent");
  assert.equal(stateOf({ linkSmsSentAt: null, createdAt: new Date(NOW - 5000) }), "sending");
  assert.equal(stateOf({ status: "locked" }), "locked");
  assert.equal(stateOf({ status: "claimed" }), "claimed");
  assert.equal(stateOf({ status: "refused" }), "refused");
  assert.equal(stateOf({ expiresAt: new Date(NOW - 1) }), "expired");
  assert.equal(stateOf({ proofsVerifiedAt: new Date() }), "identity");
  assert.equal(stateOf({}, { status: "cancelled" }), "closed", "annulé par l'expéditeur : le lien ne vaut plus rien");
  assert.equal(stateOf({}, { status: "pending_review" }), "under_review");
});

test("renvoi permis seulement sur un lien ouvert, trois fois au plus, à une minute d'écart", () => {
  const can = (over, txOver) => staffView({ claim: claim(over), tx: tx(txOver), now: NOW });
  assert.equal(can().canResend, true);
  assert.equal(can({ linkResendCount: 3 }).canResend, true, "les essais de l'expéditeur sont comptés à part");
  assert.equal(can({ staffResendCount: 3 }).resendBlocker, "LINK_RESEND_LIMIT");
  assert.equal(can({ linkLastResentAt: new Date(NOW - 5000) }).resendBlocker, "LINK_RESEND_COOLDOWN");
  assert.equal(can({ status: "locked" }).resendBlocker, "CLAIM_LOCKED");
  assert.equal(can({}, { status: "confirmed" }).resendBlocker, "CLAIM_CLOSED");
});

test("aucun secret ne sort ; numéro mobile money entier, carte réduite à quatre chiffres", () => {
  const view = staffView({ claim: claim(), tx: tx(), now: NOW });
  assert.equal(view.phone, "+2250700000001");
  assert.doesNotMatch(JSON.stringify(view), /EMPREINTE|CODE|OTP|Couleur/);
  assert.equal(staffView({ claim: claim(), tx: tx({ flow: "PAYNOVAL_TO_CARD_PAYOUT" }), now: NOW }).phone, "•••• 0001");
  assert.equal(staffView({ claim: claim(), tx: tx({ amountTarget: null }), now: NOW }).amount, null, "montant illisible, jamais zéro");
});

function fakeModels({ claims = [claim()], txs = [tx()] } = {}) {
  const seen = { filters: [], txFilters: [] };
  const chain = (rows) => {
    const q = { select: () => q, sort: () => q, skip: () => q, limit: () => q, lean: async () => rows };
    return q;
  };
  return {
    seen,
    Claim: { find: (filter) => { seen.filters.push(filter); return chain(claims); }, countDocuments: async () => claims.length },
    Transaction: { find: (filter) => { seen.txFilters.push(filter); return chain(txs); } },
  };
}

test("la recherche et l'état viennent de listes closes ; la simulation n'apparaît jamais", async () => {
  const bench = fakeModels();
  const page = await listClaimsForStaff({ ...bench, query: { state: "locked", limit: "9999", page: "-2" }, now: NOW });
  assert.deepEqual(bench.seen.filters[0], { mode: { $ne: "sandbox" }, ...FILTERS.locked(NOW) });
  assert.equal(page.page, 1);
  assert.equal(page.data.length, 1);

  const hostile = fakeModels();
  await listClaimsForStaff({ ...hostile, query: { state: "constructor", q: { $gt: "" } }, now: NOW });
  assert.deepEqual(hostile.seen.filters[0], { mode: { $ne: "sandbox" }, transaction: { $in: [] } }, "recherche illisible : aucun résultat, jamais tout");
});
