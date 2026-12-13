"use strict";

/**
 * Journal du contrôle d'éligibilité sans donnée personnelle (2026-12-13, règle B.4).
 *
 * Constaté (rapport d'audit) : l'instantané « de débogage » journalisé à chaque
 * contrôle portait l'adresse e-mail, le nom complet et les objets bruts de
 * vérification de l'e-mail et du téléphone. Ce test échoue si l'un revient.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const src = fs
  .readFileSync(path.join(__dirname, "../src/middleware/requireTransactionEligibility.js"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

test("l'instantané de diagnostic ne porte ni e-mail, ni nom, ni objet de vérification brut", () => {
  const start = src.indexOf("function buildDebugUserSnapshot(");
  const body = src.slice(start, src.indexOf("\n}\n", start));
  assert.ok(start > -1);
  assert.doesNotMatch(body, /email: cleanEmail|fullName:|emailVerification: user\.emailVerification|phoneVerification: user\.phoneVerification/);
  assert.match(body, /id: cleanString\(user\._id \|\| user\.id\)/);
});
