"use strict";

/**
 * OÙ TROUVER LES OPÉRATIONS CONFIRMÉES PAR LE PRESTATAIRE (2026-12-30).
 *
 * Trois collections portent de l'argent mobile money réel : les transactions,
 * les paiements d'invités et leurs remboursements. Lecture seule.
 */

const { SYNC_FLOWS } = require("../monerails/monerailsSyncRules");
const { liveOnlyFilter } = require("../../utils/accountMode");
const rules = require("./providerCostRules");

const PAGE = 100;
/** Un transfert par lien peut être confirmé longtemps après sa création. */
const CREATED_MARGIN_MS = 45 * 86400000;

const modelOf = (conn, name) => require(`../../models/${name}`)(conn);

/** Confirmées, puis éventuellement remboursées : le prestataire a facturé dans les deux cas. */
function transactionFilter(since) {
  return {
    mode: "live",
    flow: { $in: [...SYNC_FLOWS] },
    status: { $in: ["confirmed", "refunded"] },
    createdAt: { $gte: new Date(since.getTime() - CREATED_MARGIN_MS) },
    confirmedAt: { $gte: since },
    "metadata.execution.submittedAt": { $exists: true },
  };
}

const guestPaymentFilter = (since) => ({
  ...liveOnlyFilter(),
  rail: "mobilemoney",
  status: "succeeded",
  confirmedAt: { $gte: since },
});

const guestRefundFilter = (since) => ({
  ...liveOnlyFilter(),
  kind: "PAYOUT",
  status: "payout_succeeded",
  "payout.mock": { $ne: true },
  "payout.settledAt": { $gte: since },
});

async function describeGuestPayments(conn, intents) {
  const references = intents.map((intent) => intent.settlementReference).filter(Boolean);
  const settlements = references.length
    ? await modelOf(conn, "CagnotteExternalSettlement")
        .find({ reference: { $in: references } })
        .select("reference netToVault fx")
        .lean()
    : [];
  const byReference = new Map(settlements.map((row) => [row.reference, row]));

  // Pas encore crédité à la cagnotte : ses revenus manqueraient. Relevé au tour suivant.
  return intents
    .filter((intent) => byReference.has(intent.settlementReference))
    .map((intent) => rules.describeGuestPayment(intent, byReference.get(intent.settlementReference)));
}

const SOURCES = Object.freeze({
  transactions: {
    model: "Transaction",
    filter: transactionFilter,
    sort: { confirmedAt: 1 },
    fields:
      "reference flow providerReference confirmedAt amount amountSource currencySource senderCurrencySymbol " +
      "amountTarget currencyTarget localAmount localCurrencySymbol pricingSnapshot",
    describe: async (_conn, docs) => docs.map(rules.describeTransaction),
  },
  guestPayments: {
    model: "CollectionIntent",
    filter: guestPaymentFilter,
    sort: { confirmedAt: 1 },
    fields: "reference providerReference confirmedAt amount currency settlementReference",
    describe: describeGuestPayments,
  },
  guestRefunds: {
    model: "CagnotteRefundSettlement",
    filter: guestRefundFilter,
    sort: { "payout.settledAt": 1 },
    fields: "reference refundSource payout.providerReference payout.settledAt",
    describe: async (_conn, docs) => docs.map(rules.describeGuestRefund),
  },
});

/** Opérations par pages de 100, des plus anciennes aux plus récentes. */
async function* loadOperations(conn, name, since) {
  const { model, filter, sort, fields, describe } = SOURCES[name];
  const cursor = modelOf(conn, model).find(filter(since)).select(fields).sort(sort).lean().cursor({ batchSize: PAGE });

  let docs = [];
  const flush = async () => {
    const described = await describe(conn, docs);
    docs = [];
    const operations = described.filter(Boolean);
    return { operations, unreadable: described.length - operations.length };
  };

  for await (const doc of cursor) {
    docs.push(doc);
    if (docs.length === PAGE) yield await flush();
  }
  if (docs.length) yield await flush();
}

/** Nombre d'opérations facturables de la période, relevées ou non. */
async function countOperations(conn, since) {
  const counts = await Promise.all(
    Object.values(SOURCES).map(({ model, filter }) => modelOf(conn, model).countDocuments(filter(since)).maxTimeMS(8000))
  );
  return counts.reduce((sum, value) => sum + value, 0);
}

module.exports = { countOperations, loadOperations };
