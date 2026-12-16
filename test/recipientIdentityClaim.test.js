"use strict";

/**
 * Identité du destinataire à la réclamation (2026-12-15) : pièce + selfie
 * (Sumsub) au premier envoi vers un numéro ou dès 200 000 F CFA / 400 $ CA.
 * Sumsub fournit le signal ; PayNoval décide — rien ne part sans identité
 * VALIDÉE dont le nom lu correspond au nom annoncé.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const R = require("../src/services/transferClaims/recipientIdentityRules");
const client = require("../src/services/sumsub/sumsubClient");

const SRC = path.join(__dirname, "../src");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");

test("exigée : premier envoi, ou dès 200 000 F CFA / 400 $ CA ; devise inconnue ⇒ exigée", () => {
  assert.deepEqual(R.identityRequirement({ amount: 5000, currency: "XOF", firstTransfer: true }), { required: true, reason: "FIRST_TRANSFER" });
  assert.equal(R.identityRequirement({ amount: 199999, currency: "XOF", firstTransfer: false }).required, false);
  assert.equal(R.identityRequirement({ amount: 200000, currency: "XOF", firstTransfer: false }).reason, "AMOUNT_THRESHOLD");
  assert.equal(R.identityRequirement({ amount: 400, currency: "cad", firstTransfer: false }).required, true);
  assert.equal(R.identityRequirement({ amount: 399.99, currency: "CAD", firstTransfer: false }).required, false);
  assert.deepEqual(R.identityRequirement({ amount: 10, currency: "EUR", firstTransfer: false }), { required: true, reason: "AMOUNT_UNREADABLE" });
  assert.equal(R.identityRequirement({ amount: null, currency: "XOF", firstTransfer: false }).required, true);
});

test("noms : ordre, accents et casse ignorés ; deux mots en commun ; un autre bénéficiaire ne passe pas", () => {
  assert.equal(R.namesMatch("Awa Koné", ["KONE AWA"]), true);
  assert.equal(R.namesMatch("Awa Marie Koné", ["Awa Kone"]), true);
  assert.equal(R.namesMatch("Moussa", ["Moussa Diop"]), true, "un seul mot donné : un seul exigé");
  assert.equal(R.namesMatch("Awa Koné", ["Awa Traoré"]), false);
  assert.equal(R.namesMatch("Awa Koné", []), false);
  assert.equal(R.namesMatch("", ["Awa Koné"]), false);
  assert.deepEqual(R.documentNamesOf({ info: { firstName: "Awa", lastName: "Koné", firstNameEn: "Awa", lastNameEn: "Kone" } }), ["Awa Koné", "Awa Kone"]);
});

test("décision en fermeture : seul GREEN terminé + nom concordant libère", () => {
  const green = { reviewStatus: "completed", reviewResult: { reviewAnswer: "GREEN" } };
  assert.equal(R.identityDecision({ status: green, nameMatches: true }), "approved");
  assert.equal(R.identityDecision({ status: green, nameMatches: false }), "review");
  assert.equal(R.identityDecision({ status: green, nameMatches: null }), "review");
  assert.equal(R.identityDecision({ status: { reviewStatus: "completed", reviewResult: { reviewAnswer: "RED", reviewRejectType: "FINAL" } } }), "rejected");
  assert.equal(R.identityDecision({ status: { reviewStatus: "completed", reviewResult: { reviewAnswer: "RED", reviewRejectType: "RETRY" } } }), "pending");
  assert.equal(R.identityDecision({ status: { reviewStatus: "onHold" } }), "review");
  assert.equal(R.identityDecision({ status: { reviewStatus: "pending" } }), "pending");
  assert.equal(R.identityDecision({ status: {} }), "pending");
});

test("client Sumsub : signature documentée, hôte FIXE, octets signés = octets envoyés, aucune redirection", async () => {
  assert.equal(
    client.signRequest({ secretKey: "s", ts: "1607551635", method: "post", pathWithQuery: "/resources/accessTokens/sdk", bodyString: '{"a":1}' }),
    require("crypto").createHmac("sha256", "s").update('1607551635POST/resources/accessTokens/sdk{"a":1}').digest("hex")
  );
  const calls = [];
  const http = { request: async (opts) => { calls.push(opts); return { data: { token: "t" } }; } };
  const env = { SUMSUB_APP_TOKEN: "app", SUMSUB_SECRET_KEY: "sec", SUMSUB_BASE_URL: "https://evil.example" };
  await client.createSdkAccessToken({ userId: "claim-1", levelName: "lvl", env, http });
  assert.equal(calls[0].url, "https://api.sumsub.com/resources/accessTokens/sdk", "SUMSUB_BASE_URL ne détourne pas la signature");
  assert.equal(calls[0].data, JSON.stringify({ userId: "claim-1", levelName: "lvl", ttlInSecs: 600 }));
  assert.equal(calls[0].maxRedirects, 0);
  await assert.rejects(() => client.request({ pathWithQuery: "/x", env: {}, http }), { code: "SUMSUB_CREDENTIALS_MISSING", status: 503 });
  const failing = { request: async () => Promise.reject(Object.assign(new Error("x"), { response: { status: 400, data: { errorCode: 1003, description: "Awa Koné" } } })) };
  await assert.rejects(
    () => client.request({ pathWithQuery: "/x", env, http: failing }),
    (err) => err.code === "SUMSUB_REQUEST_FAILED" && !JSON.stringify(err).includes("Awa")
  );
});

test("câblage : la porte de l'identité précède le verrou ; la relecture seule libère ; jamais l'identifiant Sumsub au client", () => {
  const svc = read("services/transferClaims/claimService.js");
  const claimFn = svc.slice(svc.indexOf("async function claim({"), svc.indexOf("async function lockAndRelease("));
  assert.match(claimFn, /identityCheck\?\.required === true && doc\.identityCheck\?\.status !== IDENTITY_STATUSES\.APPROVED/);
  assert.ok(claimFn.indexOf("identityRequired: true") < claimFn.indexOf("return lockAndRelease("), "aucun versement avant l'identité");

  const complete = svc.slice(svc.indexOf("async function completeIdentity("), svc.indexOf("module.exports"));
  assert.match(complete, /decision = identityRules\.identityDecision\(\{ status, nameMatches \}\)/);
  assert.match(complete, /if \(decision !== IDENTITY_STATUSES\.APPROVED\) return \{ claimed: false, identityStatus: decision \};/);
  assert.match(complete, /set\.status = CLAIM_STATUSES\.LOCKED;/);

  const inspectFn = svc.slice(svc.indexOf("async function inspect("), svc.indexOf("async function requestCode("));
  assert.doesNotMatch(inspectFn, /applicantId/);

  const model = read("models/TransferClaim.js");
  assert.match(model, /applicantId: \{ type: String, default: null, select: false \}/);
  assert.match(model, /required: \{ type: Boolean, default: false, immutable: true \}/);

  const init = read("services/transactions/handlers/initiateExternalTransactions.js");
  const out = init.slice(init.indexOf("async function initiateOutboundExternal("));
  assert.ok(out.indexOf("recipientIdentity = identityRequirement({") < out.indexOf("await reserveSenderFunds("));
  assert.match(out, /code: "RECIPIENT_IDENTITY_UNAVAILABLE"/);
  assert.match(out, /identity: recipientIdentity,/);

  const routes = read("routes/transferClaimRoutes.js");
  assert.match(routes, /"\/identity\/start", perLink\("claim-identity-start", 10\)/);
  assert.match(routes, /"\/identity\/complete", perLink\("claim-identity-complete", 60\)/);
});
