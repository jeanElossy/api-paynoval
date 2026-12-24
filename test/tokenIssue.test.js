"use strict";

/**
 * Un jeton émis dans la même seconde qu'une déconnexion lui survivait
 * (test d'intrusion du 2026-12-24) : la règle est maintenant à la milliseconde.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");

const { issueClaims, issuedBefore } = require("../src/utils/tokenIssue");
const { evaluateDeviceBinding } = require("../src/middleware/deviceBinding");
const { readSessionRefusal } = require("../src/middleware/sessionRevocation");

const CUT = Date.parse("2026-12-24T10:00:10.700Z");

test("⚠️ même seconde : le jeton d'avant la coupure tombe, celui d'après passe", async () => {
  for (const [at, refused] of [[CUT - 200, true], [CUT - 1, true], [CUT, false], [CUT + 100, false]]) {
    const payload = issueClaims(at);
    const device = { status: "active", sessionInvalidBefore: new Date(CUT) };
    assert.equal(evaluateDeviceBinding({ device, payload }).ok, !refused, `appareil, ${at - CUT} ms`);

    const user = { role: "user", tokensInvalidBefore: new Date(CUT) };
    const refusal = await readSessionRefusal({ user, decoded: payload, database: null });
    assert.equal(refusal?.status === 401, refused, `compte, ${at - CUT} ms`);
  }
});

test("un jeton sans millisecondes, ou aux millisecondes incohérentes, vaut le début de sa seconde", () => {
  const iat = Math.floor(CUT / 1000);
  for (const iatMs of [undefined, null, "x", CUT + 5000, CUT - 5000, NaN]) {
    assert.equal(issuedBefore({ iat, iatMs }, new Date(CUT)), true);
    assert.equal(issuedBefore({ iat: iat + 1, iatMs }, new Date(CUT)), false);
  }
});

test("sans coupure rien n'est refusé ; une date illisible ou un jeton non daté refuse", () => {
  assert.equal(issuedBefore({}, null), false);
  assert.equal(issuedBefore({}, new Date(CUT)), true);
  assert.equal(issuedBefore(null, new Date(CUT)), true);
  assert.equal(issuedBefore(issueClaims(CUT), "pas une date"), true);
});

test("la règle est la même, à l'octet près, que dans le backend", () => {
  // Empreinte partagée : modifier les DEUX dépôts ensemble.
  const source = fs.readFileSync(require.resolve("../src/utils/tokenIssue"));
  assert.equal(crypto.createHash("sha256").update(source).digest("hex"), "e0f8309aa0d04a64662c161d2a50560196a0e57bbd75fbea3b7bc560e0cca7f0");
});
