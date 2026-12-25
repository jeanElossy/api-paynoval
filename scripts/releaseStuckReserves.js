"use strict";

/**
 * RENDRE LES RÉSERVES BLOQUÉES — lecture seule par défaut.
 *
 * Les règles et leurs raisons : `src/services/transactions/stuckReserveRepair.js`.
 *
 *   node scripts/releaseStuckReserves.js                            # montre, n'écrit rien
 *   node scripts/releaseStuckReserves.js --apply --confirm=<base>   # rend l'argent
 *
 * Rejouable : une réserve déjà rendue n'est plus retenue. Un envoi parti chez le
 * prestataire lui est d'abord demandé (lecture seule chez lui aussi).
 */

require("dotenv").config();

const mongoose = require("mongoose");
const { connectTransactionsDB, getTxConn } = require("../src/config/db");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const CONFIRM = (args.find((a) => a.startsWith("--confirm=")) || "").slice("--confirm=".length);

async function main() {
  await connectTransactionsDB();
  const base = getTxConn().name;

  if (APPLY && CONFIRM !== base) {
    console.error(`❌ Rien n'est écrit : --apply exige --confirm=${base} (le nom exact de la base).`);
    return 1;
  }

  const { auditRelease, planStuckReserves, releaseStuckReserve } = require("../src/services/transactions/stuckReserveRepair");

  const { readProviderVerdict } = require("../src/services/transactions/providerVerdict");

  const plan = await planStuckReserves({ ask: readProviderVerdict });
  const ready = plan.filter((step) => step.action === "release");
  console.log(`Base : ${base} (${APPLY ? "ÉCRITURE" : "lecture seule"})`);
  console.log(`${plan.length} réserve(s) bloquée(s), dont ${ready.length} à rendre.\n`);

  for (const { tx, action, reason } of plan) {
    const since = tx.fundsReservedAt ? new Date(tx.fundsReservedAt).toISOString().slice(0, 10) : "date inconnue";
    console.log(`${action === "release" ? "À RENDRE   " : "À EXAMINER "} ${tx.reference || tx._id} · ${tx.status} · depuis ${since} · ${reason}`);
  }

  if (!APPLY) {
    if (ready.length) console.log(`\nPour rendre l'argent : ajouter --apply --confirm=${base}`);
    return 0;
  }

  let failures = 0;
  for (const { tx } of ready) {
    try {
      const out = await releaseStuckReserve(tx._id);
      console.log(out.released ? `✅ ${out.reference || tx._id} : ${out.amount} ${out.currency} rendus` : `—  ${tx.reference || tx._id} : ${out.reason}`);
      const audit = out.released ? await auditRelease(out, { actor: "script", source: "releaseStuckReserves" }) : { ok: true };
      if (!audit.ok) console.error(`⚠️ ${tx.reference} : argent rendu, trace d'audit NON écrite (${audit.error})`);
    } catch (err) {
      failures += 1;
      console.error(`❌ ${tx.reference || tx._id} : ${err?.message || err} — rien n'a été écrit pour cette transaction`);
    }
  }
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
