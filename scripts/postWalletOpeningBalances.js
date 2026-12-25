"use strict";

/**
 * SOLDES D'OUVERTURE DES PORTEFEUILLES — lecture seule par défaut.
 *
 * Les règles et leurs raisons : `src/services/ledger/walletOpeningBalance.js`.
 *
 *   node scripts/postWalletOpeningBalances.js
 *   node scripts/postWalletOpeningBalances.js --apply --confirm=<base> --motif="Solde de test posé à la main"
 *
 * ⚠️ Refusé en production : un solde client sans origine y est un incident, pas
 * un départ. Aucun solde n'est modifié ; rejouable sans effet.
 */

require("dotenv").config();

const mongoose = require("mongoose");
const { connectTransactionsDB, getTxConn } = require("../src/config/db");

const args = process.argv.slice(2);
const option = (name) => (args.find((a) => a.startsWith(`--${name}=`)) || "").slice(name.length + 3);
const APPLY = args.includes("--apply");

async function main() {
  await connectTransactionsDB();
  const base = getTxConn().name;

  if (APPLY && require("../src/services/appEnv").APP_ENV === "production") {
    console.error("❌ Rien n'est écrit : cet environnement est la PRODUCTION.");
    return 1;
  }
  if (APPLY && option("confirm") !== base) {
    console.error(`❌ Rien n'est écrit : --apply exige --confirm=${base} (le nom exact de la base).`);
    return 1;
  }

  const { decideOpening, openingReference, postWalletOpening } = require("../src/services/ledger/walletOpeningBalance");
  const { reconcileWalletsAgainstLedger } = require("../src/services/reconciliation/walletLedgerReconciliationService");
  const { LedgerEntry } = require("../src/services/transactions/shared/runtime");

  const drifted = [];
  await reconcileWalletsAgainstLedger({
    limit: 100000,
    keepResults: false,
    onWallet: (result) => result.anomalies.length && drifted.push(result),
  });

  console.log(`Base : ${base} (${APPLY ? "ÉCRITURE" : "lecture seule"}) · ${drifted.length} portefeuille(s) en écart\n`);

  let failures = 0;
  let ready = 0;
  for (const result of drifted) {
    const label = `…${result.userId.slice(-6).toUpperCase()} ${result.currency}`;
    const alreadyOpened = Boolean(await LedgerEntry.exists({ reference: openingReference(result.userId, result.currency) }));
    const decision = decideOpening(result, { alreadyOpened });

    if (decision.action !== "open") {
      console.log(`À EXAMINER  ${label} · ${decision.reason}`);
      continue;
    }
    ready += 1;
    console.log(`À REPRENDRE ${label} · ${decision.amount} · solde ${decision.stored}, grand livre ${decision.projected}`);
    if (!APPLY) continue;

    try {
      const out = await postWalletOpening({ walletId: result.walletId, reason: option("motif") });
      console.log(out.posted ? `✅ ${label} : écriture d'ouverture de ${out.amount} ${out.currency}` : `—  ${label} : ${out.reason}`);
    } catch (err) {
      failures += 1;
      console.error(`❌ ${label} : ${err?.message || err} — rien n'a été écrit pour ce portefeuille`);
    }
  }

  if (!APPLY && ready) console.log(`\nPour écrire : ajouter --apply --confirm=${base} --motif="…"`);
  return failures ? 1 : 0;
}

main()
  .catch((err) => {
    console.error("❌ arrêt :", err?.message || err);
    return 2;
  })
  .then(async (code) => {
    await mongoose.disconnect().catch(() => {});
    process.exit(code);
  });
