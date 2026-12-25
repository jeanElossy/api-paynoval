"use strict";

/** Une transaction ne se ferme pas en gardant l'argent du client. Aucune connexion. */

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const { CLOSED_STATUSES, holdsFundsWhileClosed } = require("../src/services/transactions/shared/heldFundsGuard");

const connection = mongoose.createConnection();
const Transaction = require("../src/models/Transaction")(connection);

/** Une transaction « déjà en base », dont on change le statut. */
function stored(fields) {
  return Transaction.hydrate({ _id: new mongoose.Types.ObjectId(), reference: "T-1", mode: "live", fundsReserved: true, ...fields });
}

/** Les gardes `pre("save")` du VRAI modèle, sans écrire en base. */
const saveHooks = (doc) => Transaction.schema.s.hooks.execPre("save", doc, []);

test("fermer en gardant la réserve est refusé, quel que soit le statut final", async () => {
  for (const status of CLOSED_STATUSES) {
    const tx = stored({ status: "pending" });
    tx.status = status;
    await assert.rejects(async () => saveHooks(tx), { code: "FUNDS_STILL_HELD" }, status);
  }
});

test("argent rendu, capturé ou jamais réservé ⇒ la fermeture passe", () => {
  for (const status of CLOSED_STATUSES) {
    assert.equal(holdsFundsWhileClosed({ status, fundsReserved: true, reserveReleased: true }), false);
    assert.equal(holdsFundsWhileClosed({ status, fundsReserved: true, fundsCaptured: true }), false);
    assert.equal(holdsFundsWhileClosed({ status, fundsReserved: false }), false);
  }
  assert.equal(holdsFundsWhileClosed({ status: "processing", fundsReserved: true }), false);
});

test("une ancienne transaction déjà close reste réparable", async () => {
  const tx = stored({ status: "cancelled" });
  tx.reserveReleased = true;
  await saveHooks(tx);
  const untouched = stored({ status: "cancelled" });
  untouched.cancelReason = "note";
  await saveHooks(untouched);
});
