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

test("corridor : Canada et CAD seulement ; retrait vers soi ET transfert à un tiers ; type EXIGÉ", () => {
  const out = (body, u, cur = "CAD") => () =>
    corridor.validateOutboundExternalCorridor({ flow: "PAYNOVAL_TO_INTERAC_PAYOUT", body, senderUser: u, currencySource: cur, currencyTarget: cur });
  assert.equal(codeOf(out({ txType: "WITHDRAW" }, user("Canada", "CAD"))), "ok");
  // Transfert Interac à un tiers (2026-12-16) : EN PLUS du retrait vers soi.
  assert.equal(codeOf(out({ txType: "TRANSFER" }, user("Canada", "CAD"))), "ok");
  assert.equal(codeOf(out({ action: "send" }, user("Canada", "CAD"))), "INTERAC_OPERATION_TYPE_REQUIRED", "jamais deviné");
  assert.equal(codeOf(out({ txType: "WITHDRAW" }, user("Côte d'Ivoire", "XOF"), "XOF")), "INTERAC_NOT_AVAILABLE_FOR_COUNTRY");
  assert.equal(
    codeOf(() => corridor.validateInboundExternalCorridor({ flow: "INTERAC_COLLECTION_TO_PAYNOVAL", body: { txType: "DEPOSIT" }, receiverUser: user("Canada", "CAD"), currencySource: "CAD", currencyTarget: "CAD" })),
    "ok"
  );
  assert.deepEqual(corridor.COUNTRY_RULES.canada.depositRails, ["card", "interac"]);
  assert.deepEqual(corridor.COUNTRY_RULES.canada.withdrawRails, ["card", "interac"]);
  assert.deepEqual(corridor.COUNTRY_RULES.canada.transferPayoutRails, ["card", "interac"]);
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


test("prix : dépôt, retrait ET transfert Interac au Canada (méthode INTERAC, depuis le CAD seulement)", () => {
  const { construireGrille } = require("../src/services/pricing/corridorGrid");
  const { validateProposedRule } = require("../src/services/pricing/ruleValidation");
  const interac = construireGrille().filter((r) => r.scope.method === "INTERAC");
  assert.deepEqual(interac.map((r) => r.code).sort(), ["DEPOSIT_INTERAC_CA", "TRANSFER_INTERAC_CA_CAD", "WITHDRAW_INTERAC_CA"]);
  for (const r of interac) {
    assert.equal(r.scope.provider, "interac");
    assert.equal(r.scope.fromCurrency, "CAD", r.code);
    assert.equal(validateProposedRule(r).ok !== false, true, r.code);
  }
  const engine = require("../src/services/pricing/pricingEngine");
  if (typeof engine.normalizeMethod === "function") assert.equal(engine.normalizeMethod("interac"), "INTERAC");
});

test("transfert Interac à un tiers : nom + e-mail ou numéro CANADIEN, champs nommés seulement", () => {
  const { interacRecipientOf } = require("../src/services/transactions/shared/interacContact");
  assert.deepEqual(interacRecipientOf({ interacRecipient: { name: " Marie  Tremblay ", email: "Marie@Exemple.CA" } }), {
    name: "Marie Tremblay",
    email: "marie@exemple.ca",
    phone: null,
    thirdParty: true,
  });
  assert.equal(interacRecipientOf({ interacRecipient: { name: "Marie Tremblay", phone: "+1 (416) 555-1234" } }).phone, "+14165551234");
  for (const body of [
    {},
    { interacRecipient: { name: "M", email: "m@x.ca" } },
    { interacRecipient: { name: "Marie Tremblay" } },
    { interacRecipient: { name: "Marie Tremblay", phone: "+2250701020304" } },
    { interacRecipient: { name: "Marie Tremblay", email: "pas-un-email" } },
    { interacRecipient: { name: "Marie Tremblay", email: "m@x.ca", phone: "+33123456789" } },
    { email: "m@x.ca", recipientName: "Marie Tremblay" },
  ]) {
    assert.equal(codeOf(() => interacRecipientOf(body)), "INTERAC_RECIPIENT_INVALID", JSON.stringify(body));
  }
});

test("transfert Interac à un tiers : premier envoi par e-mail / numéro, aucun lien PayNoval, nom du bénéficiaire versé", async () => {
  const { isFirstInteracTransferToRecipient } = require("../src/services/payoutRecipients/newRecipientGuard");
  const seen = [];
  const deps = (answer) => ({ exists: async (q) => (seen.push(q), answer) });
  assert.equal(await isFirstInteracTransferToRecipient({ senderId: "u1", mode: "live", contact: { email: "m@x.ca" } }, deps(false)), true);
  assert.equal(await isFirstInteracTransferToRecipient({ senderId: "u1", mode: "live", contact: { email: "m@x.ca" } }, deps(true)), false);
  assert.equal(seen[0].status, "confirmed");
  assert.equal(seen[0].operationType, "TRANSFER");
  assert.deepEqual(seen[0].$or, [{ "metadata.interacContact.email": "m@x.ca" }]);
  assert.equal(await isFirstInteracTransferToRecipient({ senderId: "u1", mode: "live", contact: {} }, deps(true)), true);

  const payload = buildInteracPayoutPayload({
    _id: "t", reference: "r", amountTarget: 50, currencyTarget: "CAD", senderName: "Jean K",
    metadata: { interacContact: { name: "Marie Tremblay", email: "m@x.ca", thirdParty: true } },
  });
  assert.equal(payload.recipient.name, "Marie Tremblay");
  assert.equal(payload.recipient.thirdParty, true);

  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "../src/services/transactions/handlers/initiateExternalTransactions.js"), "utf8");
  assert.match(src, /if \(questionExigee && !isInteracTransfer\) \{/, "pas de lien PayNoval : Interac authentifie le bénéficiaire");
  const out = src.slice(src.indexOf("async function initiateOutboundExternal("));
  assert.ok(out.indexOf("isFirstInteracTransferToRecipient({") < out.indexOf("await reserveSenderFunds("), "garde-fou avant la réserve");
});

