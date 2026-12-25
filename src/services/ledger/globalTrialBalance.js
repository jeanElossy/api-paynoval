"use strict";

/**
 * ============================================================================
 * BALANCE DE VÉRIFICATION GLOBALE — tout le grand livre, une fois par jour
 * ============================================================================
 *
 * `computeTrialBalance` vérifie UNE transaction à la fois, et seulement celles
 * de la fenêtre de balayage (48 h). Une écriture orpheline, posée sur une
 * transaction ancienne ou par un chemin qui contourne les gardes du modèle
 * (`bulkWrite`, pilote natif, shell), n'y apparaissait jamais.
 *
 * Ici, la base additionne TOUTES les écritures, par mode et par devise, et
 * l'invariant de la partie double doit tenir : Σ DÉBIT = Σ CRÉDIT.
 *
 * ── TROIS CHOIX ──────────────────────────────────────────────────────────────
 *
 * 1. Les sommes sont faites par MongoDB en `Decimal128`, donc exactes, puis
 *    comparées en décimal exact (`decimalMoney.js`), jamais en flottant.
 * 2. Lecture en instantané (`readConcern: snapshot`) : les deux jambes d'un
 *    mouvement en cours sont vues ensemble ou pas du tout. Un déséquilibre est
 *    en plus RELU avant d'être annoncé : une alerte critique fausse apprend à
 *    ignorer les vraies.
 * 3. Ce contrôle CONSTATE. Il n'écrit rien dans le grand livre (invariant 4 :
 *    on corrige par une contre-écriture, décidée par une personne).
 */

const { LEDGER_VERSION, BALANCE_EPSILON } = require("./doubleEntry");
const { parseDecimal, zero, add, sub, exceeds, format } = require("./decimalMoney");

const TYPES = Object.freeze({
  IMBALANCE: "GLOBAL_LEDGER_IMBALANCE",
  UNREADABLE: "GLOBAL_LEDGER_UNREADABLE",
});

/** Au-delà, la base abandonne la lecture plutôt que de l'imposer aux paiements. */
const DEFAULT_MAX_TIME_MS = 4 * 60 * 1000;
const RECHECK_DELAY_MS = 5000;

/** Les étapes d'agrégation. PURE : c'est elle que les tests relisent. */
function buildPipeline({ minVersion = LEDGER_VERSION } = {}) {
  const montant = {
    $convert: { input: "$amount", to: "decimal", onError: null, onNull: null },
  };
  // `NaN` et l'infini se convertissent sans erreur : ce ne sont pas des montants.
  const lisible = {
    $and: [
      { $not: [{ $in: ["$montant", [null, NaN, Infinity, -Infinity]] }] },
      { $in: ["$direction", ["DEBIT", "CREDIT"]] },
      { $eq: [{ $type: "$currency" }, "string"] },
      { $ne: ["$currency", ""] },
    ],
  };
  const sommeDe = (sens) => ({
    $sum: { $cond: [{ $and: ["$lisible", { $eq: ["$direction", sens] }] }, "$montant", 0] },
  });

  return [
    {
      $project: {
        // Même règle que `computeTrialBalanceByMode` : tout ce qui n'est pas simulé est réel.
        mode: { $cond: [{ $eq: ["$mode", "sandbox"] }, "sandbox", "live"] },
        currency: 1,
        direction: 1,
        montant,
        suivi: { $gte: [{ $ifNull: ["$metadata.ledgerVersion", 0] }, minVersion] },
        compensation: {
          $cond: [{ $eq: ["$accountType", "SYSTEM_CLEARING"] }, "$accountId", null],
        },
      },
    },
    { $set: { lisible } },
    {
      $group: {
        _id: {
          mode: "$mode",
          currency: "$currency",
          suivi: "$suivi",
          compensation: "$compensation",
        },
        debit: sommeDe("DEBIT"),
        credit: sommeDe("CREDIT"),
        entries: { $sum: 1 },
        unreadable: { $sum: { $cond: ["$lisible", 0, 1] } },
      },
    },
  ];
}

/**
 * Transforme les groupes rendus par la base en verdict. PURE.
 *
 * ⚠️ Une somme illisible n'est pas une somme nulle : elle compte comme une
 * écriture que le contrôle n'a pas su lire, et le verdict n'est plus « équilibré ».
 */
function evaluateGroups(rows = [], { epsilon = BALANCE_EPSILON } = {}) {
  const tolerance = parseDecimal(epsilon);
  const byKey = new Map();
  const clearing = [];
  let entries = 0;
  let unreadable = 0;
  let skippedLegacyEntries = 0;

  for (const row of rows) {
    const { mode, currency, suivi, compensation } = row._id || {};
    const count = Number(row.entries) || 0;

    // Écritures en partie simple d'avant la bascule : hors du contrôle, mais dites.
    if (!suivi) {
      skippedLegacyEntries += count;
      continue;
    }

    entries += count;
    unreadable += Number(row.unreadable) || 0;

    const debit = parseDecimal(row.debit);
    const credit = parseDecimal(row.credit);
    if (!debit || !credit) {
      unreadable += count;
      continue;
    }

    const key = `${mode}|${currency}`;
    const acc = byKey.get(key) || { mode, currency, debit: zero(), credit: zero() };
    acc.debit = add(acc.debit, debit);
    acc.credit = add(acc.credit, credit);
    byKey.set(key, acc);

    if (compensation) {
      // Solde d'un compte de compensation : crédits moins débits. MESURÉ, pas
      // alerté : fonds en transit et position de change y sont normaux.
      clearing.push({
        mode,
        accountId: compensation,
        currency,
        balance: format(sub(credit, debit)),
      });
    }
  }

  const currencies = [...byKey.values()]
    .map((b) => {
      const delta = sub(b.debit, b.credit);
      return {
        mode: b.mode,
        currency: b.currency,
        debit: format(b.debit),
        credit: format(b.credit),
        delta: format(delta),
        balanced: !exceeds(delta, tolerance),
      };
    })
    .sort((a, b) => `${a.mode}|${a.currency}`.localeCompare(`${b.mode}|${b.currency}`));

  const anomalies = currencies
    .filter((c) => !c.balanced)
    .map((c) => ({
      type: TYPES.IMBALANCE,
      mode: c.mode,
      currency: c.currency,
      debit: c.debit,
      credit: c.credit,
      delta: c.delta,
    }));
  if (unreadable > 0) anomalies.push({ type: TYPES.UNREADABLE, count: unreadable });

  return {
    balanced: anomalies.length === 0,
    entries,
    skippedLegacyEntries,
    unreadable,
    currencies,
    clearing: clearing.sort((a, b) => a.accountId.localeCompare(b.accountId)),
    anomalies,
  };
}

const signature = (report) =>
  JSON.stringify(report.anomalies.map((a) => [a.type, a.mode, a.currency, a.delta, a.count]));

/**
 * Lit tout le grand livre et rend le verdict.
 *
 * @param {object} deps
 * @param {import("mongoose").Model} deps.LedgerEntry
 * @returns {Promise<object>} `evaluateGroups`, avec `checkedAt` et `durationMs`
 */
async function checkGlobalLedger({
  LedgerEntry,
  maxTimeMS = DEFAULT_MAX_TIME_MS,
  recheckDelayMs = RECHECK_DELAY_MS,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const t0 = Date.now();
  const read = async () =>
    evaluateGroups(
      await LedgerEntry.aggregate(buildPipeline())
        .option({ allowDiskUse: true, maxTimeMS })
        .readConcern("snapshot")
    );

  let report = await read();
  if (!report.balanced) {
    await wait(recheckDelayMs);
    const second = await read();
    // Le même écart aux deux lectures est réel ; un écart qui bouge aussi,
    // tant qu'il en reste un : c'est la seconde lecture qui fait foi.
    second.confirmed = signature(second) === signature(report);
    report = second;
  }

  return { ...report, checkedAt: new Date(), durationMs: Date.now() - t0 };
}

module.exports = {
  TYPES,
  DEFAULT_MAX_TIME_MS,
  buildPipeline,
  evaluateGroups,
  checkGlobalLedger,
};
