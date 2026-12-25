"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  TYPES,
  buildPipeline,
  evaluateGroups,
  checkGlobalLedger,
} = require("../src/services/ledger/globalTrialBalance");
const {
  buildRunDocument,
  etatGrandLivreGlobal,
  mergeReports,
} = require("../src/services/reconciliation/reconciliationScheduler");

const row = (over = {}) => {
  const { mode = "live", currency = "XOF", suivi = true, compensation = null, ...rest } = over;
  return {
    _id: { mode, currency, suivi, compensation },
    debit: "0",
    credit: "0",
    entries: 1,
    unreadable: 0,
    ...rest,
  };
};

/** Un modèle qui rend, à chaque lecture, le jeu suivant. */
function fakeModel(reads) {
  const calls = { options: [], concerns: [], count: 0 };
  return {
    calls,
    aggregate() {
      const result = reads[Math.min(calls.count, reads.length - 1)];
      calls.count += 1;
      const chain = {
        option: (o) => (calls.options.push(o), chain),
        readConcern: (c) => {
          calls.concerns.push(c);
          return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
        },
      };
      return chain;
    },
  };
}

test("débits et crédits égaux par devise ⇒ équilibré, comptes de compensation compris", () => {
  const r = evaluateGroups([
    row({ debit: "1500", credit: "1000", entries: 4 }),
    row({ debit: "0", credit: "500", entries: 1, compensation: "system_clearing:XOF" }),
    row({ currency: "CAD", debit: "12.34", credit: "12.34", entries: 2 }),
  ]);
  assert.equal(r.balanced, true);
  assert.equal(r.entries, 7);
  assert.deepEqual(r.anomalies, []);
  assert.deepEqual(r.clearing, [
    { mode: "live", accountId: "system_clearing:XOF", currency: "XOF", balance: "500" },
  ]);
});

test("un seul centime manquant est vu, sur des sommes que le flottant arrondirait", () => {
  const r = evaluateGroups([
    row({ currency: "CAD", debit: "90071992547409931.02", credit: "90071992547409931.01" }),
  ]);
  assert.equal(r.balanced, false);
  assert.equal(r.anomalies[0].type, TYPES.IMBALANCE);
  assert.equal(r.anomalies[0].delta, "0.01");
});

test("deux devises déséquilibrées en sens contraire ne se compensent pas", () => {
  const r = evaluateGroups([
    row({ currency: "CAD", debit: "10", credit: "0" }),
    row({ currency: "XOF", debit: "0", credit: "10" }),
  ]);
  assert.deepEqual(r.anomalies.map((a) => a.currency), ["CAD", "XOF"]);
});

test("l'argent réel et l'argent simulé ne se compensent pas", () => {
  const r = evaluateGroups([
    row({ debit: "10", credit: "0" }),
    row({ mode: "sandbox", debit: "0", credit: "10" }),
  ]);
  assert.deepEqual(r.anomalies.map((a) => a.mode), ["live", "sandbox"]);
});

test("une écriture illisible interdit le verdict « équilibré »", () => {
  const lue = evaluateGroups([row({ debit: "5", credit: "5", entries: 3, unreadable: 1 })]);
  assert.equal(lue.balanced, false);
  assert.deepEqual(lue.anomalies, [{ type: TYPES.UNREADABLE, count: 1 }]);

  const somme = evaluateGroups([row({ debit: null, credit: "5", entries: 2 })]);
  assert.equal(somme.balanced, false, "une somme absente n'est pas une somme nulle");
});

test("les écritures d'avant la partie double sont exclues ET comptées", () => {
  const r = evaluateGroups([row({ suivi: false, debit: "99", credit: "0", entries: 12 })]);
  assert.equal(r.balanced, true);
  assert.equal(r.entries, 0);
  assert.equal(r.skippedLegacyEntries, 12);
});

test("la lecture se fait en instantané, bornée dans le temps", async () => {
  const model = fakeModel([[row({ debit: "1", credit: "1" })]]);
  const r = await checkGlobalLedger({ LedgerEntry: model });
  assert.equal(r.balanced, true);
  assert.deepEqual(model.calls.concerns, ["snapshot"]);
  assert.ok(model.calls.options[0].maxTimeMS > 0);
  assert.equal(model.calls.count, 1, "un grand livre équilibré n'est lu qu'une fois");
});

test("un écart passager n'est pas annoncé, un écart qui tient l'est", async () => {
  const faux = [row({ debit: "1", credit: "0" })];
  const bon = [row({ debit: "1", credit: "1" })];
  const wait = async () => {};

  const passager = await checkGlobalLedger({ LedgerEntry: fakeModel([faux, bon]), wait });
  assert.equal(passager.balanced, true);

  const reel = await checkGlobalLedger({ LedgerEntry: fakeModel([faux, faux]), wait });
  assert.equal(reel.balanced, false);
  assert.equal(reel.confirmed, true);
});

test("une lecture en échec LÈVE : elle ne rend jamais un verdict", async () => {
  await assert.rejects(
    checkGlobalLedger({ LedgerEntry: fakeModel([new Error("temps dépassé")]) }),
    /temps dépassé/
  );
});

test("le rapport distingue équilibré, déséquilibré et NON VÉRIFIÉ", () => {
  const ko = etatGrandLivreGlobal(null, new Error("temps dépassé"));
  assert.equal(ko.checked, false);
  assert.equal(ko.balanced, null);
  assert.match(ko.error, /temps dépassé/);

  const global = evaluateGroups([row({ debit: "3", credit: "1" })]);
  const report = mergeReports({ anomalies: [] }, { anomalies: [] }, null, null, global);
  const doc = buildRunDocument(report, {
    workerId: "t",
    startedAt: new Date(),
    durationMs: 1,
    globalLedger: etatGrandLivreGlobal(global),
  });
  assert.equal(doc.healthy, false);
  assert.equal(doc.anomaliesByType[TYPES.IMBALANCE], 1);
  assert.equal(doc.globalLedger.checked, true);
  assert.equal(doc.globalLedger.balanced, false);
});

test("l'agrégation ne contient aucune étape d'écriture", () => {
  const etapes = buildPipeline().flatMap((e) => Object.keys(e));
  assert.deepEqual(etapes, ["$project", "$set", "$group"]);
});
