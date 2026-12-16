"use strict";

/**
 * Rail Interac, lot 1 (2026-12-16) : dépôt par demande d'argent et retrait
 * vers SES PROPRES coordonnées vérifiées, comptes du Canada en CAD. Adaptateur
 * réel fermé tant que la spécification n'est pas branchée ; simulation ouverte.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const flows = require("../src/services/transactions/handlers/flowHelpers");
const corridor = require("../src/services/transactions/handlers/corridorValidation");
const registry = require("../src/services/transactions/providers/providerExecutorRegistry");
const selector = require("../src/providers/providerSelector");
const { interacContactOf } = require("../src/services/transactions/shared/interacContact");
const { buildInteracPayoutPayload } = require("../src/services/transactions/providers/interacExecutor");

const user = (country, currency, extra = {}) => ({
  _id: "u1",
  country,
  currency,
  isBlocked: false,
  accountStatus: "active",
  emailVerified: true,
  phoneVerified: true,
  kycStatus: "verified",
  ...extra,
});
const codeOf = (fn) => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return e.code;
  }
};

test("flux : retrait vers Interac et dépôt depuis Interac ; prestataire = interac, jamais lu de l'appelant", () => {
  assert.equal(flows.resolveExternalFlow({ funds: "paynoval", destination: "interac", action: "withdraw" }), "PAYNOVAL_TO_INTERAC_PAYOUT");
  assert.equal(flows.resolveExternalFlow({ funds: "e-transfer", destination: "paynoval", action: "deposit" }), "INTERAC_COLLECTION_TO_PAYNOVAL");
  assert.equal(flows.resolveProviderForFlow("PAYNOVAL_TO_INTERAC_PAYOUT", { provider: "visa_direct" }), "interac");
  const exec = registry.resolveExecutor({ flow: "PAYNOVAL_TO_INTERAC_PAYOUT", provider: "monerails" });
  assert.equal(exec.provider, "interac");
});

test("corridor : Canada et CAD seulement ; un TRANSFER par Interac est refusé (retrait vers soi uniquement)", () => {
  const out = (body, u, cur = "CAD") => () =>
    corridor.validateOutboundExternalCorridor({ flow: "PAYNOVAL_TO_INTERAC_PAYOUT", body, senderUser: u, currencySource: cur, currencyTarget: cur });
  assert.equal(codeOf(out({ txType: "WITHDRAW" }, user("Canada", "CAD"))), "ok");
  assert.equal(codeOf(out({ txType: "TRANSFER" }, user("Canada", "CAD"))), "INTERAC_WITHDRAW_ONLY");
  assert.equal(codeOf(out({ action: "send" }, user("Canada", "CAD"))), "INTERAC_WITHDRAW_ONLY");
  assert.equal(codeOf(out({ txType: "WITHDRAW" }, user("Côte d'Ivoire", "XOF"), "XOF")), "INTERAC_NOT_AVAILABLE_FOR_COUNTRY");
  assert.equal(
    codeOf(() => corridor.validateInboundExternalCorridor({ flow: "INTERAC_COLLECTION_TO_PAYNOVAL", body: { txType: "DEPOSIT" }, receiverUser: user("Canada", "CAD"), currencySource: "CAD", currencyTarget: "CAD" })),
    "ok"
  );
  assert.deepEqual(corridor.COUNTRY_RULES.canada.depositRails, ["card", "interac"]);
  assert.deepEqual(corridor.COUNTRY_RULES.canada.withdrawRails, ["card", "interac"]);
  assert.deepEqual(corridor.COUNTRY_RULES.canada.transferPayoutRails, ["card"], "aucun transfert à un tiers par Interac");
});

test("coordonnées : celles du PROFIL, vérifiées seulement ; jamais celles du corps", () => {
  assert.deepEqual(interacContactOf(user("Canada", "CAD", { email: "A@B.CA", phone: "+14165551234" })), { email: "a@b.ca", phone: "+14165551234" });
  assert.deepEqual(interacContactOf(user("Canada", "CAD", { email: "a@b.ca", phoneVerified: false, phone: "+14165551234" })), { email: "a@b.ca", phone: null });
  assert.equal(codeOf(() => interacContactOf(user("Canada", "CAD", { email: "a@b.ca", emailVerified: false, phoneVerified: false }))), "INTERAC_CONTACT_MISSING");

  const payload = buildInteracPayoutPayload({
    _id: "t1",
    reference: "PNV-1",
    amountTarget: 100,
    currencyTarget: "CAD",
    senderName: "Jean K",
    metadata: { interacContact: { email: "a@b.ca" }, externalRecipient: { email: "pirate@x.com" } },
  });
  assert.equal(payload.recipient.email, "a@b.ca");
  assert.equal(JSON.stringify(payload.recipient).includes("pirate"), false, "le destinataire vient du profil, jamais du corps");
  assert.equal(codeOf(() => buildInteracPayoutPayload({ _id: "t", reference: "r", amountTarget: 1, currencyTarget: "CAD", metadata: {} })), "INTERAC_CONTACT_MISSING");
});

test("réel FERMÉ (aucun appel inventé) ; simulation ouverte au même nom", async () => {
  const live = selector.getProviderAdapter({ rail: "interac", provider: "interac", mode: "live", appEnv: "staging" });
  await assert.rejects(() => live.payout({}), { code: "INTERAC_NOT_INTEGRATED", status: 503 });
  await assert.rejects(() => live.collect({}), { code: "INTERAC_NOT_INTEGRATED" });
  assert.deepEqual(await live.retrieve({}), { outcome: "uncertain", code: "INTERAC_NOT_INTEGRATED" });
  assert.equal(selector.getProviderAdapter({ rail: "interac", provider: "interac", mode: "sandbox" }).provider, "interac");
  assert.throws(() => selector.getProviderAdapter({ rail: "interac", provider: "visa_direct", mode: "live", appEnv: "staging" }));
});

test("initiation : Interac RÉEL refusé AVANT toute réserve tant que la spécification n'est pas branchée", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "../src/services/transactions/handlers/initiateExternalTransactions.js"), "utf8");
  const out = src.slice(src.indexOf("async function initiateOutboundExternal("), src.indexOf("async function initiateInboundExternal("));
  const inb = src.slice(src.indexOf("async function initiateInboundExternal("));
  for (const part of [out, inb]) {
    const guard = part.indexOf("assertInteracOpenFor(flow,");
    assert.ok(guard > 0, "garde absente");
    const reserve = part.search(/await (reserveSenderFunds|submitExternalExecution)\(/);
    assert.ok(reserve > guard, "la garde doit précéder toute réserve ou exécution");
  }
  assert.match(src, /code: "INTERAC_UNAVAILABLE"/);
  assert.equal(require("../src/providers/interac/interacAdapter").describeInterac().ready, false);
});

test("garde Interac : réel REFUSÉ, simulation ouverte, autres flux non concernés (comportement)", () => {
  const { _assertInteracOpenFor } = require("../src/services/transactions/handlers/initiateExternalTransactions");
  assert.throws(() => _assertInteracOpenFor("PAYNOVAL_TO_INTERAC_PAYOUT", { mode: "live" }), { code: "INTERAC_UNAVAILABLE", status: 503 });
  assert.throws(() => _assertInteracOpenFor("INTERAC_COLLECTION_TO_PAYNOVAL", { mode: "live" }), { code: "INTERAC_UNAVAILABLE" });
  assert.doesNotThrow(() => _assertInteracOpenFor("PAYNOVAL_TO_INTERAC_PAYOUT", { mode: "sandbox" }));
  assert.doesNotThrow(() => _assertInteracOpenFor("PAYNOVAL_TO_MOBILEMONEY_PAYOUT", { mode: "live" }));
});


test("prix : DEPOSIT_INTERAC_CA et WITHDRAW_INTERAC_CA (méthode INTERAC, CAD, Canada) ; aucun transfert Interac", () => {
  const { construireGrille } = require("../src/services/pricing/corridorGrid");
  const { validateProposedRule } = require("../src/services/pricing/ruleValidation");
  const interac = construireGrille().filter((r) => r.scope.method === "INTERAC");
  assert.deepEqual(interac.map((r) => r.code).sort(), ["DEPOSIT_INTERAC_CA", "WITHDRAW_INTERAC_CA"]);
  for (const r of interac) {
    assert.equal(r.scope.provider, "interac");
    assert.equal(r.scope.fromCurrency, "CAD");
    assert.notEqual(r.scope.txType, "TRANSFER");
    assert.equal(validateProposedRule(r).ok !== false, true, r.code);
  }
  const engine = require("../src/services/pricing/pricingEngine");
  if (typeof engine.normalizeMethod === "function") assert.equal(engine.normalizeMethod("interac"), "INTERAC");
});
