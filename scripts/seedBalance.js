// scripts/seedBalance.js
//
// Pose un ancien solde de démonstration sur un compte de TEST. Le solde qui fait
// foi vit dans le grand livre : ce champ n'est lu par aucun paiement.
//
// Garde-fous (2026-12-24) : le script écrivait dans la base désignée par le
// `.env`, production comprise, sur un compte codé en dur.
//
//   node scripts/seedBalance.js --user=<id>
require("dotenv").config();
const mongoose = require("mongoose");
const { assertSafeForDestructiveWrite } = require("../src/utils/dbEnvironmentGuard");

async function main() {
  const userId = (process.argv.find((a) => a.startsWith("--user=")) || "").slice("--user=".length);
  if (!mongoose.isValidObjectId(userId) || !userId) throw new Error("Préciser --user=<identifiant du compte de test>.");
  if (process.env.NODE_ENV === "production") throw new Error("Refus : NODE_ENV=production.");

  assertSafeForDestructiveWrite(process.env.MONGO_URI_USERS, { nomScript: "seedBalance" });

  await mongoose.connect(process.env.MONGO_URI_USERS);
  const User = require("../src/models/User");
  const updated = await User.findByIdAndUpdate(userId, {
    balance: mongoose.Types.Decimal128.fromString("25000.00"),
  });
  console.log(updated ? "✅ Solde de démonstration posé." : "❌ Compte introuvable : rien écrit.");
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
