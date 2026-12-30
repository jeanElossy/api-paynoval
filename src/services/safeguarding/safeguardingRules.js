"use strict";

/**
 * Protection des fonds clients : règles PURES, calcul décimal exact.
 *
 * BCEAO, instruction 001-01-2024, art. 48 : à la fin de chaque jour ouvrable, on
 * rapproche le solde des comptes de cantonnement et le total des soldes clients.
 * Banque du Canada, protection des fonds : mesure quotidienne, et chaque manque
 * a une cause, une correction et une mesure de prévention.
 */
const { add, compare, format, parseDecimal, sub, zero } = require("../ledger/decimalMoney");

const DAY_MS = 24 * 3600 * 1000;

/** Le jour comptable est celui d'Abidjan, qui est aussi l'heure universelle. */
const dayOf = (date) => new Date(date).toISOString().slice(0, 10);
const startOf = (day) => new Date(`${day}T00:00:00.000Z`);
const endOf = (day) => new Date(startOf(day).getTime() + DAY_MS);
const isBusinessDay = (day) => ![0, 6].includes(startOf(day).getUTCDay());

/** Le relevé d'un jour se confirme avant la fin du jour ouvrable suivant. */
function deadlineOf(day) {
  let next = dayOf(endOf(day));
  while (!isBusinessDay(next)) next = dayOf(endOf(next));
  return endOf(next);
}

/** Montant saisi : chiffres, et décimales seulement si la devise en a. `null` = refusé. */
function readBalance(value, decimals) {
  const text = typeof value === "string" ? value.trim() : "";
  const pattern = decimals > 0 ? new RegExp(`^\\d{1,15}(\\.\\d{1,${decimals}})?$`) : /^\d{1,15}$/;
  return pattern.test(text) ? text : null;
}

/** Comptes qui protégeaient les fonds à la fin de ce jour. */
function accountsOn(accounts, { day, currency }) {
  const end = endOf(day);
  return accounts.filter(
    (account) =>
      account.currency === currency &&
      ["active", "closed"].includes(account.status) &&
      new Date(account.decidedBy.at) < end &&
      (!account.closedBy || new Date(account.closedBy.at) >= end)
  );
}

function sumConfirmed(accounts, statements) {
  const byAccount = new Map(statements.map((statement) => [String(statement.account), statement]));
  let held = zero();
  let waiting = 0;
  let missing = 0;
  for (const account of accounts) {
    const statement = byAccount.get(String(account._id));
    if (!statement) missing += 1;
    else if (statement.status !== "confirmed") waiting += 1;
    else {
      const balance = parseDecimal(statement.balance);
      if (!balance) throw new Error("Relevé de banque illisible.");
      held = add(held, balance);
    }
  }
  return { held, waiting, missing };
}

/**
 * Où en est un jour, pour une devise. L'ordre compte : un total incomplet ou un
 * relevé absent ne dit jamais « couvert ».
 */
function dayState({ snapshot, accounts, statements, gaps = [], now }) {
  const { day, currency } = snapshot;
  const owed = parseDecimal(snapshot.owed);
  if (!owed) throw new Error("Total dû illisible.");
  const base = { held: null, difference: null, deadline: deadlineOf(day), late: false };
  const late = now >= base.deadline;

  if (snapshot.unreadable > 0) return { ...base, state: "unreadable", late };
  if (compare(owed, zero()) === 0) return { ...base, state: "nothing_owed" };

  const open = accountsOn(accounts, { day, currency });
  if (!open.length) return { ...base, state: "no_account", late };

  const mine = statements.filter((statement) => statement.day === day && statement.status !== "rejected");
  const { held, waiting, missing } = sumConfirmed(open, mine);
  if (missing || waiting) {
    if (!isBusinessDay(day) && !waiting) return { ...base, state: "not_required" };
    return { ...base, state: missing ? "to_enter" : "to_confirm", late };
  }

  const difference = sub(held, owed);
  const covered = compare(difference, zero()) >= 0;
  const explained = gaps.some((gap) => gap.day === day && gap.currency === currency);
  return {
    ...base,
    held: format(held),
    difference: format(difference),
    state: covered ? "covered" : explained ? "short_explained" : "short",
    late: false,
  };
}

/** Ce qui réveille l'équipe : un manque non expliqué, un total illisible, un relevé en retard, aucun compte. */
function alertOf({ day, currency, state, late }) {
  if (state === "short" || state === "unreadable") return { day, currency, state, severity: "critical" };
  if (late) return { day, currency, state, severity: "warning" };
  return null;
}

module.exports = { accountsOn, alertOf, dayOf, dayState, deadlineOf, endOf, isBusinessDay, readBalance, startOf };
