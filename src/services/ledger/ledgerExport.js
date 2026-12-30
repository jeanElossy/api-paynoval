"use strict";

/**
 * Écritures du grand livre pour le comptable. Un extrait est COMPLET ou refusé :
 * un fichier coupé en silence fausserait une clôture. Les comptes de simulation
 * n'y entrent pas.
 */
const { add, compare, format, parseDecimal, zero } = require("./decimalMoney");

const MAX_ROWS = 20_000;
const MAX_DAYS = 92;
const DAY_MS = 24 * 3600 * 1000;
const FIELDS = "createdAt reference transactionId entryType accountType accountId direction amount currency status";

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Jours entiers, dernier jour compris. */
function readPeriod({ from, to }) {
  const valid = [from, to].every((day) => /^\d{4}-\d{2}-\d{2}$/.test(String(day)) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)));
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = valid ? new Date(Date.parse(`${to}T00:00:00.000Z`) + DAY_MS) : null;
  if (!valid || end <= start) throw refuse(400, "PERIOD_INVALID", "Période invalide.");
  if (end - start > MAX_DAYS * DAY_MS) throw refuse(400, "PERIOD_TOO_LONG", "Trois mois au plus par fichier.");
  return { start, end };
}

/** Débits et crédits par devise : ils doivent être égaux, et le fichier le montre. */
function totalsOf(rows) {
  const totals = new Map();
  for (const { currency, direction, amount } of rows) {
    const value = parseDecimal(amount);
    if (!value) throw refuse(409, "LEDGER_UNREADABLE", "Une écriture porte un montant illisible.");
    if (!totals.has(currency)) totals.set(currency, { DEBIT: zero(), CREDIT: zero() });
    const row = totals.get(currency);
    row[direction] = add(row[direction], value);
  }
  return [...totals].sort().map(([currency, { DEBIT, CREDIT }]) => ({
    currency,
    debit: format(DEBIT),
    credit: format(CREDIT),
    balanced: compare(DEBIT, CREDIT) === 0,
  }));
}

async function readLedgerExport({ LedgerEntry, from, to, maxRows = MAX_ROWS }) {
  const { start, end } = readPeriod({ from, to });
  const docs = await LedgerEntry.find({ createdAt: { $gte: start, $lt: end }, mode: { $ne: "sandbox" } })
    .sort({ createdAt: 1, _id: 1 })
    .limit(maxRows + 1)
    .select(FIELDS)
    .lean();
  if (docs.length > maxRows) throw refuse(409, "PERIOD_TOO_LARGE", "Trop d'écritures pour un seul fichier : choisissez une période plus courte.");

  const rows = docs.map((doc) => ({ ...doc, _id: String(doc._id), transactionId: String(doc.transactionId), amount: String(doc.amount) }));
  return { from, to, rows, totals: totalsOf(rows) };
}

module.exports = { readLedgerExport, readPeriod, totalsOf };
