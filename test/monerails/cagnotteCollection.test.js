"use strict";

/**
 * Participations de cagnotte par mobile money (payeur invité) : elles passent
 * par le partenaire (Monerails en réel), et leur confirmation obéit aux mêmes
 * règles que les transactions — montant relu chez le prestataire, comparé à
 * l'intention avant que l'argent ne devienne réel.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { confirmCollection } = require("../../src/services/collections/collectionService");

function fakeConn(intent) {
  const updates = [];
  return {
    updates,
    models: {
      CollectionIntent: {
        findOne() {
          return { lean: async () => intent };
        },
        async updateOne(filter, change) {
          updates.push({ filter, change });
          return { modifiedCount: 1 };
        },
        findOneAndUpdate(filter, change) {
          updates.push({ filter, change });
          return { lean: async () => ({ ...intent, ...change.$set }) };
        },
      },
    },
  };
}

const intent = {
  _id: "abc",
  reference: "COL-1",
  status: "pending",
  amount: 5000,
  currency: "XOF",
  purpose: "cagnotte_participation",
};

test("montant relu différent de l'intention : REFUS, rien n'est confirmé", async () => {
  const conn = fakeConn({ ...intent });

  await assert.rejects(
    () =>
      confirmCollection(conn, {
        reference: "COL-1",
        providerStatus: "succeeded",
        amountVerified: true,
        amount: 50,
        currency: "XOF",
      }),
    { code: "SETTLEMENT_AMOUNT_MISMATCH" }
  );
  assert.equal(conn.updates.length, 0);
});

test("devise relue différente : REFUS", async () => {
  const conn = fakeConn({ ...intent });
  await assert.rejects(
    () =>
      confirmCollection(conn, {
        reference: "COL-1",
        providerStatus: "succeeded",
        amountVerified: true,
        amount: 5000,
        currency: "XAF",
      }),
    { code: "SETTLEMENT_AMOUNT_MISMATCH" }
  );
  assert.equal(conn.updates.length, 0);
});

test("montant relu identique : la confirmation suit son cours (l'intention passe en succès)", async () => {
  const conn = fakeConn({ ...intent });
  try {
    await confirmCollection(conn, {
      reference: "COL-1",
      providerStatus: "succeeded",
      amountVerified: true,
      amount: 5000,
      currency: "xof",
    });
  } catch (err) {
    // Sans base, la publication de l'événement de domaine (étape SUIVANTE) lève :
    // ce n'est pas le contrôle de montant.
    assert.notEqual(err.code, "SETTLEMENT_AMOUNT_MISMATCH");
  }
  assert.ok(conn.updates.length >= 1, "l'intention doit avoir été mise à jour");
  assert.equal(conn.updates[0].change.$set.status, "succeeded");
});

test("statut intermédiaire : aucun contrôle de montant nécessaire, rien ne devient réel", async () => {
  const conn = fakeConn({ ...intent });
  const res = await confirmCollection(conn, {
    reference: "COL-1",
    providerStatus: "processing",
    amountVerified: true,
    amount: 1,
    currency: "XOF",
  });
  assert.equal(res.outcome, "pending");
});

test("la consigne au payeur (valider, code, page de l'opérateur) remonte jusqu'à la réponse", () => {
  const service = fs.readFileSync(
    path.join(__dirname, "../../src/services/collections/collectionService.js"),
    "utf8"
  );
  const controller = fs.readFileSync(
    path.join(__dirname, "../../src/controllers/collectionIntentController.js"),
    "utf8"
  );
  assert.match(service, /return \{ intent: \{ \.\.\.doc, \.\.\.maj \}, replayed: false, nextAction \};/);
  assert.match(controller, /const \{ intent, replayed, nextAction = null \} = await initiateCollection/);
  assert.match(controller, /\n\s+nextAction,\n\s+\},/);
});

test("en réel, l'encaissement invité demande l'adaptateur au sélecteur (donc Monerails pour le mobile money)", () => {
  const service = fs.readFileSync(
    path.join(__dirname, "../../src/services/collections/collectionService.js"),
    "utf8"
  );
  assert.match(service, /getProviderAdapter\(\{ rail, provider, mode: "live" \}\)/);
});
