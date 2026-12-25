"use strict";

/**
 * Défauts trouvés par le test d'intrusion de Tx-Core (2026-12-24), un test par
 * défaut : chacun échoue sur l'ancien code.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const jwt = require("jsonwebtoken");

const SRC = path.join(__dirname, "..", "src");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const activeCode = (rel) => read(rel).split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
const functionSource = (source, name) => {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} introuvable`);
  return source.slice(start, source.indexOf("\n}\n", start) + 3);
};

for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8").split("\n")) {
  const key = line.split("=")[0].trim();
  if (key && !key.startsWith("#") && !process.env[key]) process.env[key] = "test";
}
const SECRET = "secret-de-test-assez-long-pour-hs256-0123456789";
process.env.JWT_SECRET = SECRET;
delete process.env.JWT_KEYS;
delete process.env.JWKS_URI;

function stub(rel, exports) {
  const id = require.resolve(path.join(SRC, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

/* ── Le jeton provisoire d'avant le code 2FA ────────────────────────────── */

test("⚠️ un défi 2FA n'ouvre pas le service qui déplace l'argent", async () => {
  let accountRead = 0;
  stub("config/db.js", { getUsersConn: () => { accountRead += 1; return null; } });
  const { protect } = require("../src/middleware/authMiddleware");
  const attempt = (claims) =>
    new Promise((resolve) => {
      const token = jwt.sign(claims, SECRET, { algorithm: "HS256", expiresIn: "5m" });
      const headers = { authorization: `Bearer ${token}` };
      protect({ headers, get: (name) => headers[String(name).toLowerCase()], originalUrl: "/api/v1/transactions", method: "GET" }, {}, resolve);
    });

  const USER = "64ab64ab64ab64ab64ab64ab";
  for (const claims of [
    { sub: USER, typ: "2fa_challenge" },
    { sub: USER, purpose: "service-control-step-up" },
    { id: USER, typ: "refresh" },
  ]) {
    assert.equal((await attempt(claims))?.status, 401, JSON.stringify(claims));
  }
  assert.equal(accountRead, 0, "refusé avant de lire le compte");

  // Témoin : une vraie session va jusqu'à la lecture du compte.
  await attempt({ id: USER, role: "user" });
  assert.equal(accountRead, 1);
});

/* ── Mobile money : le pays du téléphone ────────────────────────────────── */

test("⚠️ l'opérateur reçoit le pays verrouillé par le serveur, au versement comme au dépôt", async () => {
  const sent = [];
  const record = async (payload) => { sent.push(payload); return { ok: true, providerReference: "po_1", status: "processing" }; };
  stub("providers/providerSelector.js", { getProviderAdapter: () => ({ payout: record, collect: record }) });
  const executor = require("../src/services/transactions/providers/mobilemoneyExecutor");
  const tx = (more) => ({ _id: "64ab64ab64ab64ab64ab64ab", reference: "PN-1", provider: "wave", amount: 1000, amountSource: 1000, amountTarget: 1000, currencySource: "XOF", currencyTarget: "XOF", ...more });
  const corridorLock = { sourceCountry: "Sénégal", targetCountry: "Côte d'Ivoire" };

  await executor.executeMobileMoneyPayout({ transaction: tx({ flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT", metadata: { corridorLock } }) });
  await executor.startMobileMoneyCollection({ transaction: tx({ flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL", metadata: { corridorLock } }) });
  // Dépôt sans verrou : absent, jamais le pays du compte crédité à la place.
  await executor.startMobileMoneyCollection({ transaction: tx({ flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL", country: "Côte d'Ivoire", metadata: {} }) });

  assert.deepEqual(sent.map((payload) => payload.country), ["Côte d'Ivoire", "Sénégal", null]);
});

/* ── Ce que l'opérateur lit en retour ───────────────────────────────────── */

test("⚠️ l'accusé rendu à l'opérateur ne porte pas notre comptabilité", () => {
  const source = activeCode("controllers/providerWebhookController.js");
  const fields = source.match(/const ACK_FIELDS = \[[^\]]+\];/)[0];
  const acknowledgement = new Function(`${fields}${functionSource(source, "acknowledgement")}; return acknowledgement;`)();

  assert.deepEqual(
    acknowledgement({ success: true, eventId: "evt_1", treasuryRevenue: 25, treasuryUserId: "u", treasuryLabel: "l", transactionId: "t" }),
    { success: true, eventId: "evt_1" }
  );
  assert.match(source, /return res\.status\(result\.statusCode\)\.json\(acknowledgement\(result\.body\)\);/);
  assert.doesNotMatch(source, /json\(result\.body\)/);
});

/* ── Corps de requête piégés ────────────────────────────────────────────── */

const ROUTES = activeCode("routes/transactionsRoutes.js");

test("⚠️ un montant est un nombre, ou un texte qui n'est que ce nombre", () => {
  const { readAmount } = require("../src/utils/montant");
  for (const good of [1000, 12.5, "1000", "1 000", "12,5", " 12.50 "]) assert.ok(readAmount(good) > 0, JSON.stringify(good));
  for (const bad of [[1000], ["1000"], { $gt: 0 }, true, null, undefined, "1000abc", "1000;", "1e9", "0x10", ""]) {
    assert.ok(Number.isNaN(readAmount(bad)), JSON.stringify(bad));
  }
  // Deux mises en forme passent AVANT la validation : même règle partout, et
  // l'illisible reste illisible pour que le validateur refuse.
  assert.match(functionSource(ROUTES, "normalizeInitiateBody"), /b\.amount = readAmount\(rawAmount\);/);
  assert.doesNotMatch(ROUTES, /parseFloat/);
  const { settleInitiationFacts } = require("../src/services/transactions/shared/initiationFacts");
  assert.equal(settleInitiationFacts({ amount: "1000abc" }).amount, "1000abc");
  assert.deepEqual(settleInitiationFacts({ amount: [1000] }).amount, [1000]);
  assert.equal(settleInitiationFacts({ amount: "1 000,5" }).amount, 1000.5);
});

test("⚠️ une réponse secrète en objet ou en liste vaut « absente », pas une panne", () => {
  const pickFirst = (...values) => values.find((value) => value !== undefined && value !== null && String(value).trim() !== "");
  const normalize = new Function("pickFirst", `${functionSource(ROUTES, "normalizeConfirmBody")}; return normalizeConfirmBody;`)(pickFirst);
  const answerOf = (body) => {
    const req = { body };
    normalize(req, {}, () => {});
    return req.body;
  };

  for (const trap of [{ $ne: null }, ["rep"], true]) assert.ok(!answerOf({ securityAnswer: trap }).securityAnswer, JSON.stringify(trap));
  // Un ancien nom de champ reste lu, puis disparaît du corps.
  assert.deepEqual(answerOf({ securityCode: "rep" }), { securityAnswer: "rep" });
  assert.deepEqual(answerOf({ securityAnswer: 2024, validationCode: { $ne: 1 } }), { securityAnswer: "2024" });
});
