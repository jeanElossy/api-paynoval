"use strict";

/**
 * MONGOOSE 9 — LES FORMES QUI NE MARCHENT PLUS (2026-12-23)
 *
 * Passage à Mongoose 9 (pilote `mongodb` 7) pour fermer la faille critique
 * GHSA-QMHQ-MH7J-XR7C. Aucune de ces formes ne fait échouer le chargement : la
 * panne n'arrive qu'à l'exécution. Pour une garde du grand livre, ce serait un
 * refus d'écrire en pleine opération.
 *
 *   · garde `pre(..., function (next) …)` : Mongoose n'appelle plus `next` ;
 *     une garde refuse en LEVANT, elle accepte en rendant la main ;
 *   · `document.remove()` : supprimé ⇒ `deleteOne()` ;
 *   · `rawResult` : ignoré ⇒ `includeResultMetadata` ;
 *   · mise à jour par étapes (tableau) ⇒ `{ updatePipeline: true }` obligatoire ;
 *   · `new: true` : déprécié, un avertissement par appel ⇒ `returnDocument`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

function sources() {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.c?js$/.test(entry.name)) files.push(full);
    }
  };
  ["src", "scripts"].forEach((d) => walk(path.join(ROOT, d)));
  return files.map((file) => ({
    file: path.relative(ROOT, file),
    code: fs.readFileSync(file, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n"),
  }));
}

/**
 * Mises à jour par étapes (second argument = tableau littéral) qui ne se
 * déclarent pas. Ajouté le 2026-12-23 : une de ces formes avait échappé au
 * passage à Mongoose 9 dans le backend et ne se voyait qu'en ligne.
 */
function undeclaredPipelines(code) {
  const found = [];
  const call = /\.(updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate)\s*\(/g;
  for (let m = call.exec(code); m; m = call.exec(code)) {
    let depth = 1;
    let quote = null;
    let i = call.lastIndex;
    const starts = [i];
    for (; i < code.length && depth > 0; i += 1) {
      const c = code[i];
      if (quote) {
        if (c === "\\") i += 1;
        else if (c === quote) quote = null;
      } else if (c === "/" && code[i + 1] === "/") {
        i = code.indexOf("\n", i);
        if (i < 0) break;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if ("([{".includes(c)) depth += 1;
      else if (")]}".includes(c)) depth -= 1;
      else if (c === "," && depth === 1) starts.push(i + 1);
    }
    const isPipeline = starts.length > 1 && code.slice(starts[1]).trimStart().startsWith("[");
    if (isPipeline && !/updatePipeline\s*:\s*true/.test(code.slice(starts[1], i))) found.push(m[1]);
  }
  return found;
}

const FORBIDDEN = [
  ["garde qui attend `next`", /\.pre\([^;{]*?function\s*\w*\s*\(\s*next\b/, 'schema.pre("save", function guard(next) {'],
  ["garde nommée qui attend `next`", /function\s+(refuse|guard)\w*\s*\(\s*next\b/, "const refuse = function refuse(next) {"],
  ["`document.remove()`", /\.remove\(\s*\)/, "await doc.remove();"],
  ["option `rawResult`", /\brawResult\s*:/, "{ rawResult: true }"],
  ["option `new: true | false`", /\bnew\s*:\s*(true|false)\b/, "{ upsert: true, new: true }"],
];

const all = sources();

test("le balayage lit bien le code (sinon il ne prouverait rien)", () => {
  assert.ok(all.length > 150, `${all.length} fichiers lus`);
  assert.ok(all.some((s) => s.file === "src/models/LedgerEntry.js" && /ledgerEntrySchema\.pre\("save"/.test(s.code)));
});

for (const [label, pattern, fault] of FORBIDDEN) {
  test(`aucune forme retirée par Mongoose 9 : ${label}`, () => {
    assert.ok(pattern.test(fault), "le motif doit reconnaître la faute");
    assert.deepEqual(all.filter((s) => pattern.test(s.code)).map((s) => s.file), []);
  });
}

test("aucune mise à jour par étapes ne part sans se déclarer", () => {
  assert.deepEqual(undeclaredPipelines('Model.updateMany({ a: { $lte: now } }, [{ $set: { b: "x, (y" } }])'), ["updateMany"]);
  assert.deepEqual(undeclaredPipelines("Model.updateMany({ a: 1 }, [{ $set: { b: 2 } }], { updatePipeline: true })"), []);
  assert.deepEqual(all.flatMap((s) => undeclaredPipelines(s.code).map((name) => `${s.file} : ${name}`)), []);
});
