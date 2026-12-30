"use strict";

const { add, format, parseDecimal, sub } = require("../ledger/decimalMoney");
const { decimalsForCurrency } = require("../pricing/pricingEngine");
const { readClientFundsOwed } = require("./clientFundsOwed");
const { accountsOn, alertOf, dayOf, dayState, endOf, readBalance } = require("./safeguardingRules");
const { PROTECTIONS } = require("../../models/safeguarding");

const DAYS_SHOWN = 35;
const DAY_MS = 24 * 3600 * 1000;
const MIN_TEXT = 10;

function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code, expose: true });
}
const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const upper = (value) => text(value, 10).toUpperCase();
const plain = (value) => (value === null || value === undefined ? null : String(value));

function readActor(actor, now) {
  const staffId = text(actor?.staffId, 64);
  if (!staffId) throw fail(400, "ACTOR_REQUIRED", "Auteur de l'action absent.");
  return { staffId, email: text(actor?.email, 200) || null, at: now };
}
function readReason(value) {
  const reason = text(value, 500);
  if (reason.length < MIN_TEXT) throw fail(400, "REASON_REQUIRED", "Motif de 10 caractères minimum.");
  return reason;
}

function createSafeguardingService({ models, readOwed, readLedgerCheck, now = () => new Date() }) {
  const { Account, Day, Statement, Gap } = models;

  /**
   * Fige le total dû pour la veille. Un jour déjà figé ne bouge plus ; un jour
   * manqué ne se reconstitue pas : l'écran le montre comme non mesuré.
   */
  async function closeDay() {
    const at = now();
    const day = dayOf(at.getTime() - DAY_MS);
    if (await Day.exists({ day })) return { day, created: 0 };

    const [lines, ledger] = await Promise.all([readOwed(), readLedgerCheck()]);
    const docs = lines.map((line) => {
      const owed = add(parseDecimal(line.wallets), parseDecimal(line.vaults));
      return { ...line, day, owed: format(owed), ledgerCheckedAt: ledger.checkedAt, ledgerHealthy: ledger.healthy, computedAt: at };
    });
    try {
      // Une transaction : toutes les devises du jour, ou aucune.
      await Day.db.transaction((session) => Day.create(docs, { session, ordered: true }));
    } catch (err) {
      if (err?.code !== 11000) throw err;
      return { day, created: 0 };
    }
    return { day, created: docs.length };
  }

  async function load() {
    const from = dayOf(now().getTime() - DAYS_SHOWN * DAY_MS);
    const [accounts, snapshots, statements, gaps] = await Promise.all([
      Account.find({}).sort({ createdAt: -1 }).limit(200).lean(),
      Day.find({ day: { $gte: from } }).sort({ day: -1, currency: 1 }).lean(),
      Statement.find({ day: { $gte: from } }).sort({ createdAt: -1 }).lean(),
      Gap.find({ day: { $gte: from } }).sort({ createdAt: -1 }).lean(),
    ]);
    return { accounts, snapshots, statements, gaps };
  }

  function describeDays({ accounts, snapshots, statements, gaps }) {
    const at = now();
    return snapshots.map((snapshot) => {
      const ofDay = (rows) => rows.filter((row) => row.day === snapshot.day && row.currency === snapshot.currency);
      return {
        ...snapshot,
        wallets: plain(snapshot.wallets),
        vaults: plain(snapshot.vaults),
        owed: plain(snapshot.owed),
        inTransit: plain(snapshot.inTransit),
        ...dayState({ snapshot, accounts, statements: ofDay(statements), gaps, now: at }),
        accounts: accountsOn(accounts, snapshot).map(({ _id }) => String(_id)),
        statements: ofDay(statements).map((row) => ({ ...row, balance: plain(row.balance) })),
        gaps: ofDay(gaps).map((row) => ({ ...row, missing: plain(row.missing) })),
      };
    });
  }

  async function overview() {
    const data = await load();
    return { accounts: data.accounts, days: describeDays(data), protections: PROTECTIONS, readAt: now() };
  }

  /** Pour la tâche quotidienne : fige la veille si besoin, puis rend ce qui réclame quelqu'un. */
  async function runDaily() {
    const closed = await closeDay();
    const days = describeDays(await load());
    return { ...closed, alerts: days.map(alertOf).filter(Boolean) };
  }

  async function proposeAccount({ label, institution, country, currency, protection, lastDigits, actor }) {
    const at = now();
    const doc = {
      label: text(label, 80), institution: text(institution, 120), country: upper(country), currency: upper(currency),
      protection: text(protection, 40), lastDigits: upper(lastDigits), proposedBy: readActor(actor, at),
    };
    if (doc.label.length < 3 || doc.institution.length < 2 || !/^[A-Z]{2}$/.test(doc.country) || !/^[A-Z]{3}$/.test(doc.currency) || !PROTECTIONS.includes(doc.protection)) {
      throw fail(400, "ACCOUNT_INVALID", "Compte incomplet : nom, banque, pays, devise et type de protection.");
    }
    if (!/^[0-9A-Z]{4}$/.test(doc.lastDigits)) throw fail(400, "LAST_DIGITS_ONLY", "Donnez seulement les 4 derniers caractères du compte.");
    return Account.create(doc);
  }

  /** La personne qui propose ne valide jamais : le filtre le refuse, pas seulement l'écran. */
  async function decideAccount({ id, decision, reason, actor }) {
    const by = readActor(actor, now());
    if (decision === "close") {
      const closed = await Account.findOneAndUpdate(
        { _id: id, status: "active" },
        { $set: { status: "closed", closedBy: by, reason: readReason(reason) } },
        { returnDocument: "after" }
      );
      if (!closed) throw fail(409, "ACCOUNT_NOT_ACTIVE", "Ce compte n'est pas actif.");
      return closed;
    }
    const approve = decision === "approve";
    const decided = await Account.findOneAndUpdate(
      { _id: id, status: "proposed", "proposedBy.staffId": { $ne: by.staffId } },
      { $set: { status: approve ? "active" : "rejected", decidedBy: by, reason: approve ? null : readReason(reason) } },
      { returnDocument: "after" }
    );
    if (!decided) throw fail(409, "SECOND_PERSON_REQUIRED", "Une autre personne doit décider, sur une demande encore en attente.");
    return decided;
  }

  async function enterStatement({ accountId, day, balance, evidence, actor }) {
    const at = now();
    const enteredBy = readActor(actor, at);
    const account = await Account.findById(accountId).lean();
    if (!account) throw fail(404, "ACCOUNT_NOT_FOUND", "Compte introuvable.");
    const dayText = text(day, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayText) || endOf(dayText) > at) throw fail(400, "DAY_INVALID", "Ce jour n'est pas terminé.");
    if (!accountsOn([account], { day: dayText, currency: account.currency }).length) throw fail(409, "ACCOUNT_NOT_ACTIVE", "Ce compte n'était pas actif ce jour-là.");
    const read = readBalance(balance, decimalsForCurrency(account.currency));
    if (read === null) throw fail(400, "BALANCE_INVALID", "Solde illisible : chiffres seulement, sans espace.");
    const proof = text(evidence, 200);
    if (proof.length < 3) throw fail(400, "EVIDENCE_REQUIRED", "Indiquez la référence du relevé.");
    try {
      return await Statement.create({ account: account._id, currency: account.currency, day: dayText, balance: read, evidence: proof, enteredBy });
    } catch (err) {
      if (err?.code === 11000) throw fail(409, "STATEMENT_EXISTS", "Un relevé existe déjà pour ce compte et ce jour.");
      throw err;
    }
  }

  async function decideStatement({ id, decision, reason, actor }) {
    const by = readActor(actor, now());
    const confirm = decision === "confirm";
    // On retire sa propre erreur ; on ne confirme jamais sa propre saisie.
    const filter = { _id: id, status: "entered", ...(confirm ? { "enteredBy.staffId": { $ne: by.staffId } } : null) };
    const decided = await Statement.findOneAndUpdate(
      filter,
      { $set: { status: confirm ? "confirmed" : "rejected", decidedBy: by, reason: confirm ? null : readReason(reason) } },
      { returnDocument: "after" }
    );
    if (!decided) throw fail(409, "SECOND_PERSON_REQUIRED", "Une autre personne doit confirmer, sur un relevé encore en attente.");
    return decided;
  }

  async function explainGap({ day, currency, cause, correction, prevention, actor }) {
    const by = readActor(actor, now());
    const words = { cause: text(cause, 2000), correction: text(correction, 2000), prevention: text(prevention, 2000) };
    if (Object.values(words).some((value) => value.length < MIN_TEXT)) {
      throw fail(400, "GAP_INCOMPLETE", "Dites la cause, la correction et la prévention.");
    }
    const line = describeDays(await load()).find((row) => row.day === day && row.currency === currency);
    if (!line || !["short", "short_explained"].includes(line.state)) throw fail(409, "NO_GAP", "Aucun manque constaté ce jour-là.");
    const missing = format(sub(parseDecimal(line.owed), parseDecimal(line.held)));
    return Gap.create({ day, currency, missing, ...words, by });
  }

  return { closeDay, decideAccount, decideStatement, enterStatement, explainGap, overview, proposeAccount, runDaily };
}

let service = null;
function getSafeguardingService() {
  if (service) return service;
  const conn = require("../../config/db").getTxConn();
  const Run = require("../../models/ReconciliationRun")(conn);
  service = createSafeguardingService({
    models: require("../../models/safeguarding")(conn),
    readOwed: () => readClientFundsOwed({
      Wallet: require("../../models/TxWalletBalance")(conn),
      Vault: require("../../models/CagnotteVaultPosition")(conn),
      Transaction: require("../../models/Transaction")(conn),
    }),
    async readLedgerCheck() {
      const run = await Run.findOne({ status: { $ne: "running" } }).sort({ startedAt: -1 }).select("startedAt healthy").lean();
      return { checkedAt: run?.startedAt || null, healthy: typeof run?.healthy === "boolean" ? run.healthy : null };
    },
  });
  return service;
}

module.exports = { createSafeguardingService, getSafeguardingService };
