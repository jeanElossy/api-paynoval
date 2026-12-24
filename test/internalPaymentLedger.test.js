"use strict";

/**
 * AUCUNE ROUTE NE CRÉDITE SUR LA FOI D'UN `kind` REÇU
 * ============================================================================
 *
 * Ce fichier vérifiait que le paiement interne générique écrivait au grand
 * livre. Il l'écrivait bien, et c'est ce qui rendait la faille P1 invisible :
 * un crédit équilibré par `SYSTEM_CLEARING` est comptablement juste et
 * économiquement faux (de l'argent sans cause). Le chemin est retiré ; on garde
 * ici qu'il ne revienne pas sous un autre nom.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SRC = path.join(__dirname, "..", "src");

function fichiers(dossier, acc = []) {
  for (const e of fs.readdirSync(dossier, { withFileTypes: true })) {
    const p = path.join(dossier, e.name);
    if (e.isDirectory()) fichiers(p, acc);
    else if (e.name.endsWith(".js")) acc.push(p);
  }
  return acc;
}

const sansCommentaires = (s) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Un aiguillage « ce genre reçu ⇒ un crédit ». */
const AIGUILLAGE = /case\s+["'](?:bonus|cashback|adjustment_credit|cagnotte_withdrawal)["']\s*:/;

test("aucun fichier de src/ n'aiguille un crédit sur un genre reçu", () => {
  const liste = fichiers(SRC);
  assert.ok(liste.length > 100, "le balayage a perdu sa cible");

  const coupables = liste
    .filter((f) => AIGUILLAGE.test(sansCommentaires(fs.readFileSync(f, "utf8"))))
    .map((f) => path.relative(SRC, f));

  assert.deepEqual(coupables, []);
});

test("le motif reconnaît bien l'ancien aiguillage", () => {
  assert.match('switch (kind) { case "bonus": case "cashback": return { mode: "credit" }; }', AIGUILLAGE);
});

test("la primitive comptable du crédit sans cause n'existe plus", () => {
  const ledger = sansCommentaires(
    fs.readFileSync(path.join(SRC, "services", "ledgerService.js"), "utf8")
  );
  assert.doesNotMatch(ledger, /postInternalPaymentEntries|internalPayment\.credit/);
});
