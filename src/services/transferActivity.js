"use strict";

/**
 * Parcours client : parmi ces comptes, combien ont fait un premier envoi, et
 * combien sont revenus un autre jour. Des comptes seulement, aucun montant.
 */
const MAX_USERS = 1000;
/** Seuls les mouvements voulus par le client : ni correction, ni bonus, ni dépôt sur son propre compte. */
const SENDING = Object.freeze(["transfer", "purchase", "cagnotte_participation", "generic", null]);

async function readTransferActivity({ Transaction, userIds }) {
  const [row] = await Transaction.aggregate([
    {
      $match: {
        sender: { $in: userIds },
        status: "confirmed",
        mode: { $ne: "sandbox" },
        operationKind: { $in: SENDING },
        operationType: { $ne: "DEPOSIT" },
      },
    },
    { $group: { _id: { sender: "$sender", day: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } } } } },
    { $group: { _id: "$_id.sender", days: { $sum: 1 } } },
    { $group: { _id: null, first: { $sum: 1 }, returned: { $sum: { $cond: [{ $gt: ["$days", 1] }, 1, 0] } } } },
  ]).option({ maxTimeMS: 20_000 });
  return { first: row?.first || 0, returned: row?.returned || 0 };
}

module.exports = { MAX_USERS, readTransferActivity };
