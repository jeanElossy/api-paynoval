"use strict";

/**
 * SOLDE D'OUVERTURE D'UN PORTEFEUILLE CLIENT (2026-12-25).
 *
 * Constaté : deux comptes de test portent un solde de départ posé directement en
 * base (15 000,00 CAD et 850 000 XOF), sans écriture. Tout le reste est juste,
 * mais le contrôle comptable signale l'écart à chaque passage.
 *
 * Comme toute reprise comptable : on ne touche PAS au solde et on ne réécrit
 * rien, on déclare un point de départ daté et motivé.
 *
 *     CREDIT  user_wallet:<client>:<DEVISE>              écart constaté
 *     DEBIT   system_clearing:OPENING_BALANCE:<DEVISE>   même montant
 *
 * ⚠️ REFUS PAR DÉFAUT. Une seule situation est reprise : un surplus identique sur
 * le disponible et sur le total, une réserve d'accord, aucune écriture douteuse,
 * et aucune reprise antérieure. Un second écart n'est plus un départ, c'est une
 * panne : le couvrir la cacherait (règle B.1).
 */

const crypto = require("node:crypto");
const mongoose = require("mongoose");

const D = require("./decimalMoney");
const { ANOMALIES, reconcileWallet } = require("./walletLedgerReconciliation");
const {
  openingBalanceClearingAccountId,
  systemReserveAccountId,
  userWalletAccountId,
} = require("./doubleEntry");

const EXPECTED = new Set([ANOMALIES.AVAILABLE_DRIFT, ANOMALIES.TOTAL_DRIFT]);

const openingReference = (userId, currency) => `OPENING:USER_WALLET:${userId}:${currency}`;

/** Déterministe : un second passage produit la même clé de déduplication. */
const openingTransactionId = (reference) =>
  new mongoose.Types.ObjectId(crypto.createHash("sha256").update(reference).digest("hex").slice(0, 24));

/** Ce qu'on peut faire de ce portefeuille. PURE. `result` vient de `reconcileWallet`. */
function decideOpening(result = {}, { alreadyOpened = false } = {}) {
  const anomalies = result.anomalies || [];
  if (!anomalies.length) return { action: "none", reason: "d'accord avec le grand livre" };

  const review = (reason) => ({ action: "review", reason });
  const other = anomalies.find((a) => !EXPECTED.has(a.type));
  if (other) return review(`autre anomalie sur ce portefeuille : ${other.type}`);

  const available = anomalies.find((a) => a.type === ANOMALIES.AVAILABLE_DRIFT);
  const total = anomalies.find((a) => a.type === ANOMALIES.TOTAL_DRIFT);
  if (!available || !total || available.gap !== total.gap) return review("les écarts du disponible et du total diffèrent");

  const gap = D.parseDecimal(available.gap);
  if (gap === null || D.compare(gap, D.zero()) <= 0) return review("le solde est INFÉRIEUR au grand livre : de l'argent manque");
  if (alreadyOpened) return review("un solde d'ouverture existe déjà : cet écart est nouveau");

  return { action: "open", amount: D.format(gap), stored: available.stored, projected: available.projected, reason: "solde de départ sans écriture" };
}

/**
 * Relit le portefeuille et ses écritures, rejuge, puis écrit — le tout dans une
 * transaction Mongo : aucun mouvement ne peut se glisser entre les deux.
 */
async function postWalletOpening({ walletId, reason, actor = "script", runtime = require("../transactions/shared/runtime") }) {
  if (String(reason || "").trim().length < 15) throw new Error("Motif obligatoire (15 caractères au moins).");
  if (!runtime.canUseSharedSession()) throw new Error("Aucune transaction Mongo possible sur cette base : rien n'est écrit.");

  const { postDoubleEntry } = require("../ledgerService");
  const TxWalletBalance = require("../../models/TxWalletBalance")(require("../../config/db").getTxConn());
  const session = await runtime.startTxSession();

  try {
    return await runtime.runInTransaction(session, async (active) => {
      const wallet = await TxWalletBalance.findById(walletId).session(active).lean();
      if (!wallet) return { posted: false, reason: "portefeuille introuvable" };

      const userId = String(wallet.user);
      const currency = String(wallet.currency).toUpperCase();
      const reference = openingReference(userId, currency);
      const accounts = [userWalletAccountId(userId, currency), systemReserveAccountId(userId, currency)];

      const entries = await runtime.LedgerEntry.find({ accountId: { $in: accounts } }).session(active).lean();
      const decision = decideOpening(reconcileWallet({ wallet, entries }), {
        alreadyOpened: entries.some((e) => e.reference === reference),
      });
      if (decision.action !== "open") return { posted: false, reason: decision.reason };

      const leg = { amount: decision.amount, currency };
      await postDoubleEntry({
        mode: wallet.mode,
        transactionId: openingTransactionId(reference),
        reference,
        entryType: "OPENING_BALANCE",
        context: "walletOpeningBalance",
        dedupScope: reference,
        metadata: {
          reason: String(reason).trim(),
          actor,
          postedAt: new Date().toISOString(),
          storedBefore: decision.stored,
          ledgerBefore: decision.projected,
        },
        legs: [
          { ...leg, accountType: "USER_WALLET", accountId: accounts[0], userId, direction: "CREDIT" },
          { ...leg, accountType: "SYSTEM_CLEARING", accountId: openingBalanceClearingAccountId(currency), direction: "DEBIT" },
        ],
        session: active,
      });

      return { posted: true, amount: decision.amount, currency, userId, reference };
    });
  } finally {
    runtime.safeEndSession?.(session);
  }
}

module.exports = { decideOpening, openingReference, postWalletOpening };
