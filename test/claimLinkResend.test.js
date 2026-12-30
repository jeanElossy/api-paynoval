"use strict";

/**
 * Renvoi du lien de réclamation par l'expéditeur (2026-12-16). Avant : en
 * réel, un SMS du lien échoué ne pouvait jamais être renvoyé.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const rules = require("../src/services/transferClaims/claimRules");
const SRC = path.join(__dirname, "../src");

test("3 renvois au plus, une minute d'écart", () => {
  const now = Date.parse("2026-12-16T10:00:00Z");
  assert.equal(rules.linkResendBlocker({ claim: {}, now }), null);
  assert.equal(rules.linkResendBlocker({ claim: { linkResendCount: 3 }, now }), "LINK_RESEND_LIMIT");
  assert.equal(rules.linkResendBlocker({ claim: { linkResendCount: 1, linkLastResentAt: new Date(now - 30_000) }, now }), "LINK_RESEND_COOLDOWN");
  assert.equal(rules.linkResendBlocker({ claim: { linkResendCount: 1, linkLastResentAt: new Date(now - 61_000) }, now }), null);
  assert.equal(rules.CLAIM_HTTP_STATUS.LINK_SMS_FAILED, 503);
});

test("câblage : propriétaire seul, lien utilisable, renvoi réservé AVANT l'envoi, lien régénéré, échec dit", () => {
  const svc = fs.readFileSync(path.join(SRC, "services/transferClaims/claimService.js"), "utf8");
  const fn = svc.slice(svc.indexOf("async function resendClaimLink("), svc.indexOf("/* ── Identité du destinataire"));
  assert.match(fn, /sender: new mongoose\.Types\.ObjectId\(String\(senderId\)\)/, "propriétaire seul");
  assert.match(fn, /rules\.claimBlocker\(\{ claim: doc, txStatus: tx\?\.status, now \}\) \|\| rules\.linkResendBlocker\(\{ claim: doc, now, by \}\)/);
  assert.ok(fn.indexOf("$inc: { [counter]: 1 }") < fn.indexOf("rotateToken(doc)"), "réservation avant la régénération");
  assert.ok(fn.indexOf("rotateToken(doc)") < fn.indexOf("sendLinkAfterCommit("), "ancien lien désactivé avant l'envoi");
  assert.match(fn, /throw claimError\("LINK_SMS_FAILED"\)/);
  assert.doesNotMatch(fn, /req\.body\.phone|recipientPhoneE164: (?!doc\.)/, "le numéro reste celui de l'initiation");

  const routes = fs.readFileSync(path.join(SRC, "routes/transactionsRoutes.js"), "utf8");
  assert.match(routes, /"\/claim-link-resend",\s*protect,\s*requireProvenUser,\s*payerCodeLimiter\("resend"\)/);
});
