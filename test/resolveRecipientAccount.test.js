"use strict";

/**
 * Destinataire désigné par son compte (2026-12-29). Défaut couvert : pour payer
 * quelqu'un trouvé par son numéro, l'app devait recevoir son e-mail complet.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { resolveRecipientAccount, assertSameRecipient } = require("../src/middleware/resolveRecipientAccount");
const { scaPayload } = require("../src/services/security/transactionSignature");

const ID = "64b7f0c2a1b2c3d4e5f60718";
const OTHER = "64b7f0c2a1b2c3d4e5f60799";
const internal = (over = {}) => ({ funds: "paynoval", destination: "paynoval", recipientInfo: { receiverId: ID }, ...over });

async function run(body, findEmail = async () => "Awa@Example.com") {
  const asked = [];
  const req = { body };
  const error = await new Promise((resolve) =>
    resolveRecipientAccount({ findEmail: async (id) => { asked.push(id); return findEmail(id); } })(req, {}, resolve)
  );
  return { body: req.body, error, asked };
}

test("identifiant seul : l'e-mail est lu par le serveur, en minuscules", async () => {
  const { body, error, asked } = await run(internal());
  assert.equal(error, undefined);
  assert.equal(body.toEmail, "awa@example.com");
  assert.deepEqual(asked, [ID]);
  // Rien d'ajouté dans l'objet que le client a signé.
  assert.deepEqual(body.recipientInfo, { receiverId: ID });
});

test("app plus ancienne : l'e-mail envoyé est gardé, aucune lecture", async () => {
  const { body, asked } = await run(internal({ toEmail: "ami@example.com" }));
  assert.equal(body.toEmail, "ami@example.com");
  assert.deepEqual(asked, []);
});

/* App déjà installée, destinataire trouvé par son numéro : elle renvoie l'adresse MASQUÉE (2026-12-30). */

const MASKED = "aw**@example.com";

test("adresse masquée de CE compte : la vraie la remplace sous tous ses noms", async () => {
  const { body, error, asked } = await run(
    internal({
      toEmail: MASKED, recipientEmail: MASKED, email: MASKED,
      recipientInfo: { receiverId: ID, email: MASKED, mail: MASKED, name: "Awa" },
      beneficiary: { email: MASKED },
    })
  );
  assert.equal(error, undefined);
  assert.deepEqual(asked, [ID]);
  assert.doesNotMatch(JSON.stringify(body), /\*/);
  for (const v of [body.toEmail, body.recipientEmail, body.email, body.recipientInfo.email, body.recipientInfo.mail, body.beneficiary.email]) {
    assert.equal(v, "awa@example.com");
  }
  assert.equal(body.recipientInfo.name, "Awa");
});

test("adresse masquée d'un AUTRE compte : refusée, on ne choisit pas à la place du client", async () => {
  for (const toEmail of ["zz**@example.com", "aw**@example.org", "aw****@example.com", "*@*"]) {
    const { body, error } = await run(internal({ toEmail }));
    assert.equal(error?.status, 400, toEmail);
    assert.equal(error.code, "CONTRADICTORY_FIELDS");
    assert.equal(body.toEmail, toEmail);
  }
});

test("adresse masquée SANS identifiant : aucune lecture, elle ne désigne personne", async () => {
  const { body, asked } = await run(internal({ toEmail: MASKED, recipientInfo: { email: MASKED } }));
  assert.deepEqual(asked, []);
  assert.equal(body.toEmail, MASKED);
});

test("compte introuvable ou sans e-mail : 404, comme un compte d'un autre mode", async () => {
  const { body, error } = await run(internal(), async () => null);
  assert.equal(error.status, 404);
  assert.equal(error.message, "Destinataire introuvable");
  assert.equal(body.toEmail, undefined);
});

test("base illisible : l'erreur remonte, rien ne part", async () => {
  const { error, body } = await run(internal(), async () => { throw new Error("base arrêtée"); });
  assert.equal(error.message, "base arrêtée");
  assert.equal(body.toEmail, undefined);
});

for (const [name, body] of [
  ["mobile money", { funds: "paynoval", destination: "mobilemoney", recipientInfo: { receiverId: ID } }],
  ["dépôt", { funds: "mobilemoney", destination: "paynoval", recipientInfo: { receiverId: ID } }],
  ["identifiant absent", internal({ recipientInfo: {} })],
  ["identifiant qui n'en est pas un", internal({ recipientInfo: { receiverId: "awa" } })],
  ["identifiant en objet (opérateur Mongo)", internal({ recipientInfo: { receiverId: { $ne: null } } })],
  ["corps absent", undefined],
]) {
  test(`aucune lecture : ${name}`, async () => {
    const { error, asked } = await run(body);
    assert.equal(error, undefined);
    assert.deepEqual(asked, []);
  });
}

test("deux désignations du destinataire doivent nommer le même compte", () => {
  assert.doesNotThrow(() => assertSameRecipient({ receiverId: ID.toUpperCase() }, { _id: ID }));
  assert.doesNotThrow(() => assertSameRecipient({}, { _id: ID }));
  assert.doesNotThrow(() => assertSameRecipient(undefined, { _id: ID }));
  assert.throws(() => assertSameRecipient({ receiverId: OTHER }, { _id: ID }), (e) => e.status === 400 && e.code === "CONTRADICTORY_FIELDS");
});

test("le destinataire désigné par son compte est couvert par la signature du téléphone", () => {
  assert.notDeepEqual(scaPayload(internal()), scaPayload(internal({ recipientInfo: { receiverId: OTHER } })));
});

test("place dans la route : après la signature et l'idempotence, AVANT l'éligibilité et l'anti-blanchiment", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/routes/transactionsRoutes.js"), "utf8");
  const start = src.indexOf('  "/initiate",\n  protect,');
  assert.ok(start > 0);
  const route = src.slice(start, src.indexOf("asyncHandler(initiateByFlow)", start));
  const order = ["requireTransactionSignature()", "idempotency()", "  settleInitiation,", "resolveRecipientAccount()", "requireTransactionEligibility,", "amlMiddleware,"].map((s) => route.indexOf(s));
  assert.ok(order.every((at) => at > 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test("le moteur compare les deux désignations, et sa réponse ne porte pas l'e-mail", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/services/transactions/handlers/initiateInternal.js"), "utf8");
  assert.match(src, /assertSameRecipient\(recipientInfo, receiver\);/);
  const answer = src.slice(src.indexOf("res.status(201).json({"), src.indexOf("fundsReserved: true"));
  assert.ok(answer.length > 100);
  assert.doesNotMatch(answer, /email/i);
});
