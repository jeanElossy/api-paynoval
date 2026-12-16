"use strict";

/**
 * Télévirements internationaux à déclarer à CANAFE (EFTR, 2026-12-16).
 * Règles : ≥ 10 000 $ CA seul, ou règle des 24 h (même demandeur ou même
 * bénéficiaire), échéance 5 jours ouvrables, quatre-yeux avant transmission.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const rules = require("../src/services/regulatory/eftrRules");
const { createRegulatoryReportService } = require("../src/services/regulatory/regulatoryReportService");
const { runEftrScanOnce } = require("../src/services/regulatory/eftrScanner");

const H = 3600 * 1000;
const NOW = Date.parse("2026-12-16T12:00:00Z"); // mercredi

let seq = 0;
function tx({ from = "canada", to = "cote d'ivoire", cad = 1000, at = NOW - 48 * H, sender = "aaaaaaaaaaaaaaaaaaaaaaa1", receiver = null, phone = "+2250700000001", extra = {} } = {}) {
  seq += 1;
  const outgoing = from === "canada";
  return {
    _id: `tx${String(seq).padStart(4, "0")}`,
    reference: `REF${seq}`,
    sender,
    receiver,
    amountSource: outgoing ? cad : 655957,
    currencySource: outgoing ? "CAD" : "XOF",
    amountTarget: outgoing ? 655957 : cad,
    currencyTarget: outgoing ? "XOF" : "CAD",
    confirmedAt: new Date(at),
    metadata: { corridorLock: { sourceCountry: from, targetCountry: to }, externalRecipient: { phoneNumber: phone } },
    ...extra,
  };
}

test("classement : international seulement s'il touche le Canada d'un seul côté", () => {
  assert.equal(rules.classifyTransfer(tx()).direction, "outgoing");
  assert.equal(rules.classifyTransfer(tx({ from: "cote d'ivoire", to: "canada", receiver: "bbbbbbbbbbbbbbbbbbbbbbb2" })).direction, "incoming");
  assert.equal(rules.classifyTransfer(tx({ to: "canada" })).international, false, "Canada → Canada (Interac, carte) : national");
  assert.equal(rules.classifyTransfer(tx({ from: "cote d'ivoire", to: "senegal" })).international, false);
  // Échec en fermeture : jamais « national » ni « sous le seuil » par défaut.
  assert.equal(rules.classifyTransfer(tx({ extra: { metadata: {} } })).anomaly, "COUNTRY_UNREADABLE");
  assert.equal(rules.classifyTransfer(tx({ extra: { currencySource: "XOF" } })).anomaly, "CAD_AMOUNT_UNREADABLE");
  assert.equal(rules.classifyTransfer(tx({ extra: { amountSource: null } })).anomaly, "CAD_AMOUNT_UNREADABLE");
  assert.equal(rules.classifyTransfer(tx({ extra: { confirmedAt: null } })).anomaly, "DATE_UNREADABLE");
});

test("échéance : 5 jours ouvrables, week-end sauté, minuit UTC (avant l'échéance légale)", () => {
  // Mercredi 16 → mercredi 23 décembre 2026.
  assert.equal(rules.eftrDueAt(new Date("2026-12-16T15:00:00Z")).toISOString(), "2026-12-23T00:00:00.000Z");
  // Vendredi 18 → vendredi 25.
  assert.equal(rules.eftrDueAt(new Date("2026-12-18T23:59:00Z")).toISOString(), "2026-12-25T00:00:00.000Z");
  // Samedi 19 → vendredi 25 (le samedi ne compte pas).
  assert.equal(rules.eftrDueAt(new Date("2026-12-19T10:00:00Z")).toISOString(), "2026-12-25T00:00:00.000Z");
});

test("seuil : 10 000 $ CA seul ⇒ une déclaration ; 9 999,99 seul ⇒ aucune", () => {
  const big = tx({ cad: 10000 });
  const small = tx({ cad: 9999.99, sender: "ccccccccccccccccccccccc3", phone: "+2250700000099" });
  const { reports } = rules.planEftrReports({ transactions: [big, small], now: NOW });
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].transactionIds, [big._id]);
  assert.equal(reports[0].grouping, "single");
  assert.equal(reports[0].regulator, "CANAFE");
  assert.equal(reports[0].kind, "EFTR");
});

test("règle des 24 h : même demandeur, 6 000 + 5 000 en 23 h ⇒ UNE déclaration ; 25 h d'écart ⇒ aucune", () => {
  const s = "ddddddddddddddddddddddd4";
  const a = tx({ cad: 6000, at: NOW - 72 * H, sender: s, phone: "+2250700000011" });
  const b = tx({ cad: 5000, at: NOW - 49 * H, sender: s, phone: "+2250700000012" });
  const { reports } = rules.planEftrReports({ transactions: [a, b], now: NOW });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].grouping, "aggregate_24h");
  assert.deepEqual(reports[0].transactionIds, [a._id, b._id]);
  assert.equal(reports[0].totalCad, 11000);
  // Échéance depuis le télévirement qui fait franchir le seuil (le second).
  assert.equal(reports[0].dueAt.toISOString(), rules.eftrDueAt(b.confirmedAt).toISOString());

  const c = tx({ cad: 6000, at: NOW - 100 * H, sender: s, phone: "+2250700000013" });
  const d = tx({ cad: 5000, at: NOW - 75 * H, sender: s, phone: "+2250700000014" });
  assert.equal(rules.planEftrReports({ transactions: [c, d], now: NOW }).reports.length, 0);
});

test("règle des 24 h : même BÉNÉFICIAIRE, demandeurs différents ⇒ une déclaration", () => {
  const p = "+2250700000777";
  const a = tx({ cad: 7000, at: NOW - 60 * H, sender: "eeeeeeeeeeeeeeeeeeeeeee5", phone: p });
  const b = tx({ cad: 4000, at: NOW - 50 * H, sender: "fffffffffffffffffffffff6", phone: p });
  const { reports } = rules.planEftrReports({ transactions: [a, b], now: NOW });
  assert.equal(reports.length, 1);
  assert.match(reports[0].personKey, /^phone:[a-f0-9]{32}$/, "numéro en empreinte, jamais en clair");
});

test("fenêtre encore ouverte : on attend le tour suivant ; déjà couvert : jamais redéclaré", () => {
  const s = "aaaaaaaaaaaaaaaaaaaaaaa7";
  const a = tx({ cad: 6000, at: NOW - 3 * H, sender: s });
  const b = tx({ cad: 5000, at: NOW - 1 * H, sender: s });
  assert.equal(rules.planEftrReports({ transactions: [a, b], now: NOW }).reports.length, 0, "fenêtre ouverte");
  assert.equal(rules.planEftrReports({ transactions: [a, b], now: NOW + 22 * H }).reports.length, 1, "fenêtre close");

  const big = tx({ cad: 15000 });
  assert.equal(rules.planEftrReports({ transactions: [big], coveredIds: [big._id], now: NOW }).reports.length, 0);
});

test("règle du voyage : on liste ce qui MANQUE au profil, jamais les valeurs", () => {
  assert.deepEqual(rules.requesterInfoGaps({ fullName: "Jean K", address: "1 rue", dateOfBirth: new Date(), occupation: "Ingénieur" }), []);
  assert.deepEqual(rules.requesterInfoGaps({ fullName: "Jean K" }), ["address", "dateOfBirth", "occupation"]);
});

/* ── Cycle en quatre-yeux ─────────────────────────────────────────────────── */

function fakeModel(initial) {
  const docs = new Map(initial.map((d) => [String(d._id), { history: [], ...d }]));
  const matches = (doc, filter) =>
    Object.entries(filter).every(([k, v]) => {
      if (k === "_id") return String(doc._id) === String(v);
      const value = k.split(".").reduce((o, part) => (o == null ? undefined : o[part]), doc);
      if (v && typeof v === "object" && "$in" in v) return v.$in.includes(value);
      if (v && typeof v === "object" && "$ne" in v) return value !== v.$ne;
      return value === v;
    });
  return {
    docs,
    findById: (id) => ({ select: () => ({ lean: async () => docs.get(String(id)) || null }), lean: async () => docs.get(String(id)) || null }),
    exists: async ({ _id }) => docs.has(String(_id)),
    findOneAndUpdate: (filter, update) => ({
      lean: async () => {
        const doc = [...docs.values()].find((d) => matches(d, filter));
        if (!doc) return null;
        Object.assign(doc, update.$set);
        doc.history.push(update.$push.history);
        return doc;
      },
    }),
  };
}

const staff = (id, role = "compliance") => ({ staffId: id, email: `${id}@paynoval.test`, role });

test("quatre-yeux : préparer puis valider par une AUTRE personne, puis référence de CANAFE", async () => {
  const Model = fakeModel([{ _id: "r1", status: "pending", subjectUserId: "u1", totalCad: 12000, transactionIds: [] }]);
  const svc = createRegulatoryReportService({ getModel: () => Model, getUserModel: () => null });

  await assert.rejects(svc.prepare("r1", { outcome: "report", actor: staff("s1", "support") }), { code: "FORBIDDEN" });
  await svc.prepare("r1", { outcome: "report", note: "Télévirement de 12 000 $ CA vers la Côte d'Ivoire.", actor: staff("s1") });
  await assert.rejects(svc.approve("r1", { actor: staff("s1") }), { code: "FOUR_EYES_REQUIRED" });
  await assert.rejects(svc.markSubmitted("r1", { actor: staff("s2"), externalReference: "EFT-0001" }), { code: "REPORT_STATE_CONFLICT" });
  const approved = await svc.approve("r1", { actor: staff("s2") });
  assert.equal(approved.status, "approved");
  await assert.rejects(svc.markSubmitted("r1", { actor: staff("s2"), externalReference: "<x>" }), { code: "EXTERNAL_REFERENCE_REQUIRED" });
  const done = await svc.markSubmitted("r1", { actor: staff("s1"), externalReference: "EFT-2026-0001" });
  assert.equal(done.status, "submitted");
  assert.equal(done.externalReference, "EFT-2026-0001");
  assert.deepEqual(Model.docs.get("r1").history.map((h) => h.action), ["prepared:report", "approved:report", "submitted"]);
  await assert.rejects(svc.prepare("r1", { outcome: "report", actor: staff("s3") }), { code: "REPORT_STATE_CONFLICT" }, "définitif");
});

test("« non requise » : motif développé + validation par une autre personne ; refus ⇒ retour à traiter", async () => {
  const Model = fakeModel([{ _id: "r2", status: "pending", subjectUserId: "u1", totalCad: 10500, transactionIds: [] }]);
  const svc = createRegulatoryReportService({ getModel: () => Model, getUserModel: () => null });
  await assert.rejects(svc.prepare("r2", { outcome: "not_required", note: "doublon", actor: staff("s1") }), { code: "REASON_REQUIRED" });
  await svc.prepare("r2", { outcome: "not_required", note: "Remboursement intégral de l'envoi REF12, aucune somme partie.", actor: staff("s1") });
  await assert.rejects(svc.reject("r2", { actor: staff("s1"), reason: "Je me relis moi-même" }), { code: "REPORT_STATE_CONFLICT" });
  const back = await svc.reject("r2", { actor: staff("s2"), reason: "Un remboursement n'annule pas le télévirement." });
  assert.equal(back.status, "pending");
  await svc.prepare("r2", { outcome: "not_required", note: "Opération Canada → Canada mal classée, corridor corrigé.", actor: staff("s3") });
  const closed = await svc.approve("r2", { actor: staff("s2") });
  assert.equal(closed.status, "not_required");
});

/* ── Tour de détection ────────────────────────────────────────────────────── */

test("tour : obligations créées une fois (insertion conditionnée), anomalies dites sans donnée personnelle", async () => {
  const big = tx({ cad: 20000, at: NOW - 30 * H });
  const broken = tx({ cad: 500, extra: { metadata: {} } });
  const store = new Map();
  const logs = [];
  const logger = { warn: (m) => logs.push(String(m)), error: (m, o) => logs.push(`${m} ${JSON.stringify(o || {})}`) };
  const Transaction = { find: () => ({ select: () => ({ limit: () => ({ lean: async () => [big, broken] }) }) }) };
  const RegulatoryReport = {
    find: () => ({ select: () => ({ lean: async () => [...store.values()].map((d) => ({ transactionIds: d.transactionIds })) }) }),
    updateOne: async (filter, update) => {
      if (store.has(filter.groupKey)) return { upsertedCount: 0 };
      store.set(filter.groupKey, update.$setOnInsert);
      return { upsertedCount: 1 };
    },
    countDocuments: async () => 0,
  };
  const first = await runEftrScanOnce({ Transaction, RegulatoryReport, now: NOW, logger });
  assert.equal(first.created, 1);
  assert.equal(first.anomalies, 1);
  const second = await runEftrScanOnce({ Transaction, RegulatoryReport, now: NOW, logger });
  assert.equal(second.created, 0, "jamais de doublon");
  const all = logs.join("\n");
  assert.doesNotMatch(all, /\+225|20000|REF\d/, "ni numéro, ni montant, ni référence au journal");
  const saved = [...store.values()][0];
  assert.equal(saved.status, "pending");
  assert.equal(saved.mode, "live");
});

test("quatre-yeux tenu AUSSI dans la mise à jour : une préparation refaite entre la lecture et l'écriture ne s'auto-valide pas", async () => {
  // s2 lit une préparation de s1, mais entre-temps la déclaration a été refusée
  // puis re-préparée par s2 lui-même : la validation de s2 doit échouer.
  const Model = fakeModel([{ _id: "r3", status: "prepared", outcome: "report", preparedBy: { staffId: "s2" }, subjectUserId: "u1", totalCad: 11000, transactionIds: [] }]);
  Model.findById = () => ({ select: () => ({ lean: async () => ({ status: "prepared", outcome: "report", preparedBy: { staffId: "s1" } }) }) });
  const svc = createRegulatoryReportService({ getModel: () => Model, getUserModel: () => null });
  await assert.rejects(svc.approve("r3", { actor: staff("s2") }), { code: "REPORT_STATE_CONFLICT" });
  assert.equal(Model.docs.get("r3").status, "prepared");
});
