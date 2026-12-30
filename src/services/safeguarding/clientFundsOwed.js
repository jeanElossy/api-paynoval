"use strict";

/**
 * Ce que PayNoval doit à ses clients, par devise. Soldes disponibles et réservés,
 * plus les cagnottes ouvertes. Calcul fait par la base, en décimal exact ; les
 * comptes de simulation n'y entrent jamais.
 */
const LIVE = { mode: { $ne: "sandbox" } };
const ZERO = { $toDecimal: "0" };
const MAX_TIME_MS = 60 * 1000;

const isDecimal = (field) => ({ $eq: [{ $type: field }, "decimal"] });

function owedPipeline({ match, total, readable }) {
  return [
    { $match: match },
    { $project: { currency: 1, readable, total: { $cond: [readable, total, ZERO] } } },
    {
      $group: {
        _id: "$currency",
        owed: { $sum: { $max: ["$total", ZERO] } },
        negative: { $sum: { $cond: [{ $lt: ["$total", ZERO] }, 1, 0] } },
        unreadable: { $sum: { $cond: ["$readable", 0, 1] } },
      },
    },
  ];
}

const WALLETS = owedPipeline({
  match: LIVE,
  total: { $add: ["$availableAmount", "$reservedAmount"] },
  readable: { $and: [isDecimal("$availableAmount"), isDecimal("$reservedAmount")] },
});
const VAULTS = owedPipeline({ match: { ...LIVE, closedAt: null }, total: "$balance", readable: isDecimal("$balance") });

/** Fonds captés, bénéficiaire pas encore crédité. */
const IN_TRANSIT = [
  { $match: { ...LIVE, status: "processing", fundsCaptured: true, beneficiaryCredited: { $ne: true } } },
  { $group: { _id: "$currencySource", total: { $sum: { $toDecimal: "$amountSource" } } } },
];

/** @returns {Promise<Array>} une ligne par devise. Toute lecture en échec lève. */
async function readClientFundsOwed({ Wallet, Vault, Transaction }) {
  const run = (Model, pipeline) => Model.aggregate(pipeline).option({ maxTimeMS: MAX_TIME_MS, readConcern: { level: "majority" } });
  const [wallets, vaults, transit] = await Promise.all([run(Wallet, WALLETS), run(Vault, VAULTS), run(Transaction, IN_TRANSIT)]);

  const lines = new Map();
  const line = (currency) => {
    // Un solde sans devise lisible n'est rattachable à rien : on arrête tout.
    if (!/^[A-Z]{3}$/.test(String(currency))) throw new Error("Un solde client porte une devise illisible.");
    if (!lines.has(currency)) lines.set(currency, { currency, wallets: "0", vaults: "0", inTransit: "0", negativeWallets: 0, unreadable: 0 });
    return lines.get(currency);
  };
  for (const row of wallets) {
    Object.assign(line(row._id), { wallets: String(row.owed), negativeWallets: row.negative });
    line(row._id).unreadable += row.unreadable;
  }
  for (const row of vaults) {
    line(row._id).vaults = String(row.owed);
    line(row._id).unreadable += row.unreadable;
  }
  for (const row of transit) line(row._id).inTransit = String(row.total);
  return [...lines.values()];
}

module.exports = { readClientFundsOwed };
