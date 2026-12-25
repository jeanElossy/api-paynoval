"use strict";

/**
 * ============================================================================
 * RÉCONCILIATION DES FLUX FINANCIERS — TOUS LES FLUX, PAS SEULEMENT LE PARRAINAGE
 * ============================================================================
 *
 * POURQUOI CE SERVICE EXISTE
 * --------------------------
 * Les index uniques, les transactions et les clés d'idempotence empêchent les
 * incohérences **connues**. La réconciliation, elle, cherche celles qu'on n'a
 * pas prévues. C'est la différence entre se protéger et savoir. Stripe et Wise
 * réconcilient en continu, précisément parce qu'aucun garde-fou n'attrape tout.
 *
 * RÈGLE ABSOLUE : CE SERVICE NE CORRIGE RIEN
 * ------------------------------------------
 * Il lit, il compare, il signale. Jamais une écriture. Une réconciliation qui
 * répare est une seconde source de mouvements d'argent — donc un second risque
 * de double crédit, déclenché par un travail de fond que personne ne regarde.
 * Ce qui est signalé ici se corrige par le chemin normal, ou à la main, en
 * connaissance de cause.
 *
 * LES INVARIANTS VÉRIFIÉS
 * -----------------------
 *   1. `amount === availableAmount + reservedAmount` sur chaque portefeuille.
 *      Invariant local : une dérive signale un défaut dans les primitives de
 *      solde, pas dans un flux particulier.
 *   2. Un mouvement déclaré capturé doit avoir son écriture au grand livre.
 *   3. Un bénéficiaire déclaré crédité doit avoir son écriture de crédit.
 *   4. Un même mouvement ne doit pas produire deux fois la même écriture.
 *   5. Une écriture ne doit pas référencer une transaction inexistante.
 *   6. Des fonds réservés ne doivent pas rester bloqués indéfiniment.
 */

const mongoose = require("mongoose");
const { getTxConn } = require("../../config/db");

const { computeTrialBalance } = require("../ledger/doubleEntry");
const { liveOnlyFilter } = require("../../utils/accountMode");
const { AUTO_CANCELLABLE_STATUSES, getAutoCancelAfterDays } = require("../transactions/shared/autoCancelPolicy");
const { resolveGrossSource, resolveSourceCurrency } = require("../transactions/shared/outboundFailureFunds");

let logger = console;
try {
  logger = require("../../logger");
} catch {}

const ANOMALIES = Object.freeze({
  WALLET_IMBALANCE: "WALLET_IMBALANCE",
  /**
   * Débits ≠ crédits sur une transaction, POUR UNE DEVISE DONNÉE.
   *
   * C'est le seul contrôle de ce fichier qui n'a pas besoin de connaître le
   * défaut à l'avance : il attrape une écriture perdue, une écriture en double
   * ou un montant erroné, sans qu'on ait eu à imaginer le scénario. Les cinq
   * autres invariants sont énumérés à la main et ne trouvent que ce qu'on a su
   * prévoir.
   */
  LEDGER_UNBALANCED: "LEDGER_UNBALANCED",
  MISSING_LEDGER_FOR_CAPTURE: "MISSING_LEDGER_FOR_CAPTURE",
  MISSING_LEDGER_FOR_CREDIT: "MISSING_LEDGER_FOR_CREDIT",
  DUPLICATE_LEDGER_ENTRY: "DUPLICATE_LEDGER_ENTRY",
  ORPHAN_LEDGER_ENTRY: "ORPHAN_LEDGER_ENTRY",
  STUCK_RESERVATION: "STUCK_RESERVATION",
});

/** Au-delà, une réservation qui n'a pas abouti est suspecte. */
const STUCK_RESERVATION_MS = Number(
  process.env.RECONCILE_STUCK_RESERVATION_MS || 24 * 60 * 60 * 1000
);

/**
 * Un envoi en attente garde sa réserve jusqu'à son échéance (7 jours) : c'est
 * normal. Passé l'échéance, l'annulation automatique (toutes les 5 min) a une
 * heure pour rendre l'argent.
 */
const AUTO_CANCEL_GRACE_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Tolérance d'arrondi : on compare de l'argent, pas des flottants. */
const EPSILON = 0.0001;

function decimalToNumber(value) {
  if (value === null || value === undefined) return 0;
  const n = Number(value?.toString?.() ?? value);
  return Number.isFinite(n) ? n : 0;
}

function model(name) {
  const conn = getTxConn();
  if (!conn.models[name]) throw new Error(`Modèle ${name} non enregistré`);
  return conn.models[name];
}

/* -------------------------------------------------------------------------- */
/* 1. Cohérence interne des portefeuilles                                     */
/* -------------------------------------------------------------------------- */

/**
 * `amount` doit toujours valoir `availableAmount + reservedAmount`.
 *
 * C'est l'invariant le plus élémentaire du portefeuille, et le plus révélateur :
 * s'il casse, ce n'est pas un flux qui est en cause mais une primitive de solde
 * — donc potentiellement TOUS les flux.
 */
async function checkWalletBalances({ limit }) {
  const TxWalletBalance = model("TxWalletBalance");

  /**
   * TOUS les portefeuilles, comparés par la base (2026-12-24). La lecture
   * prenait les 5 000 premiers, toujours les mêmes : un écart sur le 5 001e
   * n'aurait jamais été vu. Un montant illisible est un écart, pas un zéro.
   */
  const dec = (field) => ({
    $convert: { input: { $ifNull: [field, 0] }, to: "decimal", onError: null, onNull: null },
  });

  const [checked, wallets] = await Promise.all([
    TxWalletBalance.estimatedDocumentCount(),
    TxWalletBalance.aggregate([
      {
        $addFields: {
          _gap: { $subtract: [dec("$amount"), { $add: [dec("$availableAmount"), dec("$reservedAmount")] }] },
        },
      },
      {
        $match: {
          $expr: { $or: [{ $eq: ["$_gap", null] }, { $gt: [{ $abs: "$_gap" }, EPSILON] }] },
        },
      },
      { $limit: limit },
      { $project: { user: 1, currency: 1, amount: 1, availableAmount: 1, reservedAmount: 1 } },
    ]),
  ]);

  const anomalies = wallets.map((w) => ({
    type: ANOMALIES.WALLET_IMBALANCE,
    walletId: String(w._id),
    userId: String(w.user),
    currency: w.currency,
    amount: decimalToNumber(w.amount),
    available: decimalToNumber(w.availableAmount),
    reserved: decimalToNumber(w.reservedAmount),
    expected: decimalToNumber(w.availableAmount) + decimalToNumber(w.reservedAmount),
    detail: "amount ≠ availableAmount + reservedAmount",
  }));

  return { checked, anomalies };
}

/**
 * Parcourt TOUTE la fenêtre par lots, dans l'ordre des identifiants. Un plafond
 * de sécurité existe ; s'il est atteint, le rapport le dit (`truncated`).
 */
const MAX_SCANNED = Math.max(5000, Number(process.env.RECONCILIATION_MAX_SCANNED || 200000));

async function scanAll(Model, filter, fields, batchSize, onBatch) {
  let lastId = null;
  let checked = 0;

  while (checked < MAX_SCANNED) {
    const batch = await Model.find(lastId ? { $and: [filter, { _id: { $gt: lastId } }] } : filter)
      .select(fields)
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean();

    if (batch.length) await onBatch(batch);
    checked += batch.length;
    if (batch.length < batchSize) return { checked, truncated: false };
    lastId = batch[batch.length - 1]._id;
  }

  return { checked, truncated: true };
}

/* -------------------------------------------------------------------------- */
/* 2 à 4. Transactions et leurs écritures                                     */
/* -------------------------------------------------------------------------- */

/**
 * La réconciliation est un contrôle de PRODUCTION : les transactions de
 * simulation en sont exclues à la source (`utils/accountMode.liveOnlyFilter`).
 *
 * Depuis le 2026-10-06, une transaction sandbox passe par le vrai moteur et
 * écrit au grand livre, en mode sandbox. Les critères hérités qui suivent
 * `mode` reconnaissent les transactions de l'ancien raccourci Apple Review,
 * qui n'écrivaient AUCUNE écriture et crieraient au loup.
 */
const NOT_SANDBOX = Object.freeze({
  $and: [
    { mode: { $ne: "sandbox" } },
    { isSandbox: { $ne: true } },
    { provider: { $nin: ["sandbox", "SANDBOX", "Sandbox"] } },
    { channel: { $nin: ["sandbox", "SANDBOX", "Sandbox"] } },
    { "metadata.source": { $ne: "apple_review_sandbox" } },
    { "meta.source": { $ne: "apple_review_sandbox" } },
    { "metadata.sandbox": { $ne: true } },
    { "meta.sandbox": { $ne: true } },
    { reference: { $not: /^SBX-/ } },
  ],
});

/**
 * ============================================================================
 * ANALYSE D'UNE SEULE TRANSACTION — LA RÈGLE, EXTRAITE DE SA BOUCLE
 * ============================================================================
 *
 * ── Pourquoi cette extraction ───────────────────────────────────────────────
 *
 * Ces règles vivaient dans le corps de la boucle de `checkTransactionLedger`.
 * Le contrôle déclenché par événement (`settlementConsumer`) en avait besoin
 * pour UNE transaction, à la confirmation, au lieu d'attendre le prochain
 * balayage périodique.
 *
 * Les recopier aurait produit deux jeux de règles de réconciliation comptable.
 * Ce dépôt sait ce que ça donne : deux `aml.js` de même souche, 1 234 lignes
 * d'écart, chacun recevant la moitié des correctifs. Une règle de contrôle
 * dupliquée est une règle qui finira par ne plus contrôler la même chose des
 * deux côtés — et personne ne saura laquelle a raison.
 *
 * Le balayage périodique et le contrôle événementiel appellent donc CETTE
 * fonction, et elle seule.
 *
 * @param {object} tx    la transaction (projection de `checkTransactionLedger`)
 * @param {Array}  own   ses écritures au grand livre
 * @returns {Array}      anomalies constatées (vide si tout est cohérent)
 */
function analyserTransaction(tx, own) {
  const anomalies = [];

  if (tx.fundsCaptured && !own.length) {
    anomalies.push({
      type: ANOMALIES.MISSING_LEDGER_FOR_CAPTURE,
      transactionId: String(tx._id),
      reference: tx.reference || null,
      flow: tx.flow || null,
      at: tx.fundsCapturedAt || tx.createdAt,
      detail: "fonds déclarés capturés, aucune écriture au grand livre",
    });
  }

  if (tx.beneficiaryCredited && !own.some((e) => e.direction === "CREDIT")) {
    anomalies.push({
      type: ANOMALIES.MISSING_LEDGER_FOR_CREDIT,
      transactionId: String(tx._id),
      reference: tx.reference || null,
      flow: tx.flow || null,
      at: tx.beneficiaryCreditedAt || tx.createdAt,
      detail: "bénéficiaire déclaré crédité, aucune écriture de crédit",
    });
  }

  /**
   * Deux écritures identiques (même compte, même sens, même type) pour un même
   * mouvement : c'est la signature d'un rejeu qui a franchi les gardes.
   *
   * `dedupKey` nomme le mouvement. Sans elle, tout REMBOURSEMENT normal sonnait
   * comme un doublon : il rend le montant puis les frais, deux `REVERSAL` par le
   * même compte de passage (constaté au banc, 2026-12-24). Une alarme qui sonne
   * à chaque remboursement finit ignorée. Absente des écritures anciennes.
   */
  const seen = new Map();

  for (const e of own) {
    const key = [e.accountId, e.direction, e.entryType, e.dedupKey].filter(Boolean).join("|");
    seen.set(key, (seen.get(key) || 0) + 1);
  }

  for (const [key, count] of seen) {
    if (count > 1) {
      anomalies.push({
        type: ANOMALIES.DUPLICATE_LEDGER_ENTRY,
        transactionId: String(tx._id),
        reference: tx.reference || null,
        signature: key,
        count,
        detail: "écriture comptable produite plusieurs fois pour un même mouvement",
      });
    }
  }

  /**
   * ═══ BALANCE DE VÉRIFICATION ═══════════════════════════════════════════
   *
   * L'invariant fondateur de la comptabilité en partie double :
   * `Σ DEBIT = Σ CREDIT`, **par devise**.
   *
   * Vérifié PAR DEVISE et jamais globalement — un virement peut convertir, et
   * additionner des XOF avec des CAD n'aurait aucun sens. Le raisonnement
   * complet est en tête de `services/ledger/doubleEntry.js`.
   *
   * ⚠️ Ne porte que sur les écritures `ledgerVersion >= 2`. L'historique en
   * partie simple, antérieur au 2026-08-26, est ignoré : l'inclure ferait
   * échouer le contrôle sur tout le passé, et un contrôle toujours rouge est
   * un contrôle qu'on désactive dans la semaine.
   */
  const trial = computeTrialBalance(own);

  if (!trial.balanced) {
    anomalies.push({
      type: ANOMALIES.LEDGER_UNBALANCED,
      transactionId: String(tx._id),
      reference: tx.reference || null,
      flow: tx.flow || null,
      byCurrency: trial.byCurrency,
      consideredEntries: trial.consideredEntries,
      anomaliesDeLecture: trial.anomalies,
      /**
       * Deux causes possibles, à ne pas confondre : un déséquilibre réel, ou
       * des écritures que la balance n'a pas su lire. La seconde était
       * silencieuse jusqu'au 2026-09-03 — un montant illisible comptait pour
       * zéro, un sens corrompu pour un crédit.
       */
      detail: !trial.ecartsDansLaTolerance
        ? "débits ≠ crédits sur cette transaction : " +
          Object.entries(trial.byCurrency)
            .filter(([, b]) => Math.abs(b.delta) > 0.005)
            .map(([cur, b]) => `${cur} écart ${b.delta.toFixed(4)}`)
            .join(", ")
        : "écritures ILLISIBLES : " +
          `${trial.anomalies.montantIllisible} montant(s), ` +
          `${trial.anomalies.sensInconnu} sens, ` +
          `${trial.anomalies.deviseIllisible} devise(s). ` +
          "L'équilibre ne peut pas être affirmé sur ces écritures.",
    });
  }

  return anomalies;
}

async function checkTransactionLedger({ sinceHours, limit }) {
  const Transaction = model("Transaction");
  const LedgerEntry = model("LedgerEntry");

  const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000);
  const anomalies = [];

  const scan = await scanAll(
    Transaction,
    {
      createdAt: { $gte: since },
      $or: [{ fundsCaptured: true }, { beneficiaryCredited: true }],
      ...NOT_SANDBOX,
    },
    "_id reference status flow fundsCaptured beneficiaryCredited " +
      "fundsCapturedAt beneficiaryCreditedAt createdAt",
    Math.min(limit, 1000),
    async (transactions) => {
      const entries = await LedgerEntry.find({ transactionId: { $in: transactions.map((t) => t._id) } })
        .select("_id transactionId direction entryType amount currency accountId dedupKey")
        .lean();

      /** Index : transactionId → écritures. */
      const byTx = new Map();
      for (const e of entries) {
        const key = String(e.transactionId);
        if (!byTx.has(key)) byTx.set(key, []);
        byTx.get(key).push(e);
      }

      for (const tx of transactions) {
        anomalies.push(...analyserTransaction(tx, byTx.get(String(tx._id)) || []));
      }
    }
  );

  return { ...scan, anomalies };
}

/* -------------------------------------------------------------------------- */
/* 5. Écritures orphelines                                                    */
/* -------------------------------------------------------------------------- */

/**
 * ═══ LES PARENTS LÉGITIMES D'UNE ÉCRITURE — corrigé le 2026-10-01 ══════════
 *
 * Le contrôle ne cherchait le `transactionId` que dans `transactions`. Or
 * quatre familles d'écritures n'y ont, par construction, aucun document :
 *
 *   1. les lots de CAGNOTTE (`ledgerService.postCagnotteLotEntries` et
 *      voisins) portent l'`_id` de leur RÈGLEMENT : `tx_cagnotte_settlements`,
 *      `tx_cagnotte_external_settlements`, `tx_cagnotte_refund_settlements`,
 *      `tx_cagnotte_vault_withdrawal_settlements` ;
 *   2. la CONTRE-PASSATION d'un remboursement d'invité porte un identifiant
 *      dérivé de `<référence du remboursement>:reversal` — son parent est le
 *      remboursement, retrouvé par sa référence ;
 *   3. les écritures d'OUVERTURE (`OPENING_BALANCE`, références `OPENING:` /
 *      `RESET_OPENING:`) sont des journaux autonomes : le solde repris est leur
 *      seule justification, documentée dans `metadata`.
 *
 * Résultat mesuré : chaque opération de cagnotte et chaque reprise de solde
 * levait `ORPHAN_LEDGER_ENTRY` pendant 48 h — l'alerte criait sur de l'argent
 * parfaitement rattaché, et un vrai orphelin s'y serait noyé (règle B.1).
 *
 * Ce qui reste orphelin l'est vraiment : aucune transaction, aucun règlement,
 * aucune référence d'ouverture ou de contre-passation reconnue.
 */
const SETTLEMENT_COLLECTIONS = Object.freeze([
  "tx_cagnotte_settlements",
  "tx_cagnotte_external_settlements",
  "tx_cagnotte_refund_settlements",
  "tx_cagnotte_vault_withdrawal_settlements",
]);

const OPENING_REFERENCE = /^(RESET_)?OPENING:/;
const REVERSAL_SUFFIX = ":reversal";

/**
 * Pure : décide, à partir des parents TROUVÉS, quelles écritures sont orphelines.
 *
 * @param {object[]} entries
 * @param {{ parentIds: Set<string>, refundReferences: Set<string> }} found
 */
function findOrphanEntries(entries, { parentIds = new Set(), refundReferences = new Set() } = {}) {
  const anomalies = [];

  for (const e of entries) {
    if (parentIds.has(String(e.transactionId))) continue;

    const reference = String(e.reference || "");
    const entryType = String(e.entryType || "").toUpperCase();

    if (entryType === "OPENING_BALANCE" && OPENING_REFERENCE.test(reference)) continue;

    if (
      reference.endsWith(REVERSAL_SUFFIX) &&
      refundReferences.has(reference.slice(0, -REVERSAL_SUFFIX.length))
    ) {
      continue;
    }

    anomalies.push({
      type: ANOMALIES.ORPHAN_LEDGER_ENTRY,
      ledgerEntryId: String(e._id),
      transactionId: String(e.transactionId),
      reference: e.reference || null,
      entryType: e.entryType,
      amount: decimalToNumber(e.amount),
      currency: e.currency,
      detail:
        "écriture rattachée à aucune transaction, aucun règlement de cagnotte, " +
        "ni à une reprise de solde reconnue",
    });
  }

  return anomalies;
}

async function checkOrphanLedgerEntries({ sinceHours, limit }) {
  const LedgerEntry = model("LedgerEntry");
  const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000);
  const anomalies = [];

  const scan = await scanAll(
    LedgerEntry,
    {
      createdAt: { $gte: since },
      transactionId: { $ne: null },
      // Contrôle de production : les écritures de simulation se rattachent à
      // leurs propres parents (`SandboxLedgerOperation`) et ne sont pas
      // examinées ici (`utils/accountMode.liveOnlyFilter`).
      ...liveOnlyFilter(),
    },
    "_id transactionId reference entryType amount currency",
    Math.min(limit, 1000),
    async (entries) => anomalies.push(...(await orphansAmong(entries)))
  );

  return { ...scan, anomalies };
}

async function orphansAmong(entries) {
  const Transaction = model("Transaction");

  const ids = [...new Set(entries.map((e) => String(e.transactionId)))];
  const objectIds = entries.map((e) => e.transactionId);

  const parentIds = new Set(
    (await Transaction.find({ _id: { $in: ids } }).select("_id").lean()).map((t) => String(t._id))
  );

  const missing = objectIds.filter((id) => !parentIds.has(String(id)));
  const db = getTxConn().db;

  if (missing.length) {
    for (const name of SETTLEMENT_COLLECTIONS) {
      const docs = await db
        .collection(name)
        .find({ _id: { $in: missing } }, { projection: { _id: 1 } })
        .toArray();
      for (const d of docs) parentIds.add(String(d._id));
    }
  }

  const reversalParents = [
    ...new Set(
      entries
        .map((e) => String(e.reference || ""))
        .filter((r) => r.endsWith(REVERSAL_SUFFIX))
        .map((r) => r.slice(0, -REVERSAL_SUFFIX.length))
    ),
  ];

  const refundReferences = new Set(
    reversalParents.length
      ? (
          await db
            .collection("tx_cagnotte_refund_settlements")
            .find({ reference: { $in: reversalParents } }, { projection: { reference: 1 } })
            .toArray()
        ).map((d) => String(d.reference))
      : []
  );

  return findOrphanEntries(entries, { parentIds, refundReferences });
}

/* -------------------------------------------------------------------------- */
/* 6. Réservations bloquées                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Des fonds réservés que rien ne libère, c'est de l'argent que l'utilisateur
 * voit disparaître de son solde disponible sans explication. Le worker
 * d'annulation automatique doit les rendre ; s'il ne l'a pas fait passé le
 * délai, il faut le savoir.
 */
/**
 * La requête des réserves réellement bloquées. PURE.
 *
 * ⚠️ Le délai unique de 24 h signalait comme « bloqué » TOUT envoi que son
 * destinataire n'avait pas validé le lendemain : une alerte critique permanente
 * sur un fonctionnement normal (2026-12-25). Un état en attente se juge
 * désormais sur SON échéance ; tous les autres gardent les 24 h.
 */
function stuckReservationQuery(now = new Date()) {
  const at = (ms) => new Date(now.getTime() - ms);
  return {
    fundsReserved: true,
    fundsCaptured: { $ne: true },
    reserveReleased: { $ne: true },
    $or: [
      {
        status: { $nin: ["completed", "refunded", ...AUTO_CANCELLABLE_STATUSES] },
        fundsReservedAt: { $lt: at(STUCK_RESERVATION_MS) },
      },
      { status: { $in: AUTO_CANCELLABLE_STATUSES }, autoCancelAt: { $lt: at(AUTO_CANCEL_GRACE_MS) } },
      // Échéance absente (anciennes transactions) : la même règle que l'annulation.
      {
        status: { $in: AUTO_CANCELLABLE_STATUSES },
        autoCancelAt: null,
        createdAt: { $lt: at(getAutoCancelAfterDays() * DAY_MS + AUTO_CANCEL_GRACE_MS) },
      },
    ],
    ...NOT_SANDBOX,
  };
}

async function checkStuckReservations({ limit }) {
  const Transaction = model("Transaction");
  const anomalies = [];

  /**
   * `failed` et `cancelled` NE SONT PLUS EXCLUS (2026-12-12) : une transaction
   * terminée en échec ou annulée dont la réserve n'a jamais été libérée est
   * précisément de l'argent bloqué (cas du refus du prestataire à la
   * soumission, qui ne rendait rien). L'exclure le rendait invisible.
   * Signalement seulement : la réconciliation ne corrige rien.
   */
  const stuck = await Transaction.find(stuckReservationQuery())
    .select("_id reference status flow fundsReservedAt amount amountSource currency currencySource senderCurrencySymbol money")
    .limit(limit)
    .lean();

  for (const tx of stuck) {
    anomalies.push({
      type: ANOMALIES.STUCK_RESERVATION,
      transactionId: String(tx._id),
      reference: tx.reference || null,
      status: tx.status,
      flow: tx.flow || null,
      reservedAt: tx.fundsReservedAt,
      amount: resolveGrossSource(tx),
      currency: resolveSourceCurrency(tx) || tx.currency || null,
      detail:
        tx.status === "failed" || tx.status === "cancelled"
          ? `transaction ${tx.status === "failed" ? "échouée" : "annulée"} dont la réserve n'a JAMAIS été libérée : fonds bloqués`
          : "fonds réservés ni capturés ni libérés au-delà du délai",
    });
  }

  return { checked: stuck.length, anomalies };
}

/* -------------------------------------------------------------------------- */

/**
 * Passe complète. Ne modifie RIEN.
 *
 * @returns {Promise<{healthy: boolean, checked: object, anomalies: Array}>}
 */
async function reconcileTransactions({ sinceHours = 48, limit = 5000 } = {}) {
  const [wallets, ledger, orphans, reservations] = await Promise.all([
    checkWalletBalances({ limit }),
    checkTransactionLedger({ sinceHours, limit }),
    checkOrphanLedgerEntries({ sinceHours, limit }),
    checkStuckReservations({ limit }),
  ]);

  const anomalies = [
    ...wallets.anomalies,
    ...ledger.anomalies,
    ...orphans.anomalies,
    ...reservations.anomalies,
  ];

  const report = {
    healthy: anomalies.length === 0,
    window: { sinceHours, since: new Date(Date.now() - sinceHours * 3600 * 1000) },
    checked: {
      wallets: wallets.checked,
      transactions: ledger.checked,
      ledgerEntries: orphans.checked,
      reservations: reservations.checked,
    },
    truncated: Boolean(ledger.truncated || orphans.truncated),
    anomalies,
  };

  if (report.truncated) {
    logger.error?.("[RECONCILE][TX] fenêtre NON couverte en entier", {
      checked: report.checked,
      consequence: "des écarts peuvent exister au-delà ; relever RECONCILIATION_MAX_SCANNED",
    });
  }

  if (report.healthy) {
    logger.info?.("[RECONCILE][TX] aucun écart", { checked: report.checked });
  } else {
    logger.warn?.("[RECONCILE][TX] écarts détectés", {
      count: anomalies.length,
      types: [...new Set(anomalies.map((a) => a.type))],
    });
  }

  return report;
}

/**
 * ============================================================================
 * CONTRÔLE D'UNE SEULE TRANSACTION — DÉCLENCHÉ PAR ÉVÉNEMENT
 * ============================================================================
 *
 * ── Ce que ça change ────────────────────────────────────────────────────────
 *
 * La réconciliation tournait uniquement sur MINUTERIE. Un écart entre une
 * transaction et le grand livre attendait donc le prochain balayage — jusqu'à
 * plusieurs heures pendant lesquelles un compte affichait un solde que les
 * écritures ne justifiaient pas.
 *
 * Branchée sur `transaction.confirmed.v1`, la vérification a lieu quelques
 * secondes après le mouvement. Le balayage périodique NE DISPARAÎT PAS : il
 * reste le filet qui attrape ce que le bus n'a pas livré, et les transactions
 * dont l'état a changé sans événement (rappels prestataires, rattrapages
 * manuels). Un contrôle événementiel seul aurait exactement les angles morts
 * du bus lui-même.
 *
 * ── Pourquoi il ne signale rien de prématuré ────────────────────────────────
 *
 * Les règles ne s'appliquent qu'aux transactions portant `fundsCaptured` ou
 * `beneficiaryCredited`. Une confirmation dont la capture viendra plus tard
 * (flux externes, réglés au rappel prestataire) ne porte aucun de ces drapeaux :
 * la fonction rend « rien à vérifier » au lieu d'inventer une anomalie.
 *
 * C'est ce qui distingue un détecteur utile d'un détecteur bruyant — et un
 * détecteur bruyant finit désactivé, emportant la protection qu'il apportait.
 */
async function reconcileOneTransaction(transactionId) {
  const identifiant = String(transactionId || "").trim();

  if (!identifiant) {
    return { checked: 0, anomalies: [], raison: "TRANSACTION_ID_MANQUANT" };
  }

  /**
   * ⚠️ VALIDER LA FORME AVANT D'INTERROGER MONGO — défaut mesuré le 2026-09-10.
   *
   * `findOne({ _id: "pas-un-objectid" })` ne rend pas « introuvable » : il LÈVE
   * une `CastError`. Or ce service est appelé par un consommateur du bus, pour
   * qui une exception signifie « échec temporaire, relivre ». Un identifiant
   * malformé était donc réessayé CINQ FOIS avant de partir en lettre morte —
   * en retardant à chaque tour tous les messages suivants du groupe.
   *
   * Trouvé en faisant tourner le bus contre un vrai Redis, pas en le lisant :
   * l'exception ne se produit qu'avec une valeur que le code de production ne
   * produit jamais... jusqu'au jour où un producteur mal écrit le fait.
   *
   * Une forme invalide est une réponse DÉFINITIVE, pas une panne : on la rend
   * comme telle, et le consommateur acquitte au premier passage.
   */
  if (!mongoose.Types.ObjectId.isValid(identifiant)) {
    return { checked: 0, anomalies: [], raison: "TRANSACTION_ID_INVALIDE" };
  }

  const Transaction = model("Transaction");
  const LedgerEntry = model("LedgerEntry");

  const tx = await Transaction.findOne({ _id: identifiant, ...NOT_SANDBOX })
    .select(
      "_id reference status flow fundsCaptured beneficiaryCredited " +
        "fundsCapturedAt beneficiaryCreditedAt createdAt"
    )
    .lean();

  /**
   * Transaction introuvable : ce n'est PAS une anomalie de réconciliation. Le
   * bac à sable est exclu par `NOT_SANDBOX`, et un identifiant inconnu relève
   * d'un problème de publication d'événement — que le relais et ses compteurs
   * signalent déjà. Inventer une anomalie comptable ici brouillerait les deux.
   */
  if (!tx) return { checked: 0, anomalies: [], raison: "TRANSACTION_INTROUVABLE" };

  if (!tx.fundsCaptured && !tx.beneficiaryCredited) {
    return { checked: 0, anomalies: [], raison: "RIEN_A_VERIFIER" };
  }

  const own = await LedgerEntry.find({ transactionId: tx._id })
    .select("_id transactionId direction entryType amount currency accountId dedupKey")
    .lean();

  return {
    checked: 1,
    anomalies: analyserTransaction(tx, own),
    raison: "",
  };
}

module.exports = {
  reconcileTransactions,
  reconcileOneTransaction,
  analyserTransaction,
  NOT_SANDBOX,
  checkWalletBalances,
  checkTransactionLedger,
  checkOrphanLedgerEntries,
  findOrphanEntries,
  checkStuckReservations,
  stuckReservationQuery,
  ANOMALIES,
};
