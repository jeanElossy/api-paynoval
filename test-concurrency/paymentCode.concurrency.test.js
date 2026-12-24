"use strict";

/**
 * ============================================================================
 * UN CODE NE CONFIRME QU'UN PAIEMENT, MÊME EN RAFALE (2026-12-24)
 * ============================================================================
 *
 * Un code saisi, vingt envois vers un inconnu lancés au même instant : tous
 * lisent « code tout frais, rien n'est encore parti ». Le contrôle est donc fait
 * DANS la transaction qui réserve l'argent : MongoDB rejoue la perdante, qui voit
 * alors la gagnante. Vrai service, vrais modèles, vrai conflit d'écriture.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const H = require("./lib/harness");
const { runWithTransaction } = require("../src/utils/transactionRunner");
const { assertPaymentCode, CODE_THRESHOLDS } = require("../src/services/security/paymentCode");

const DEVISE = "XOF";
const MODE = "live";
const env = { PAYMENT_CODE_ENFORCED: "true" };
const utilisateurs = [];

before(async () => {
  await H.ouvrir();
  await H.verifierIndex();
});

after(async () => {
  const e = await H.ouvrir();
  await e.Transaction.collection.deleteMany({ userId: { $in: utilisateurs } });
  await e.usersConn.collection("devices").deleteMany({ user: { $in: utilisateurs } });
  await H.nettoyer({ userIds: utilisateurs });
  await H.fermer();
});

/** Un compte approvisionné et son téléphone ; `codeAt` : dernier code saisi pour un paiement. */
async function compte(codeAt) {
  const e = await H.ouvrir();
  const user = new mongoose.Types.ObjectId();
  const deviceId = new mongoose.Types.ObjectId();
  utilisateurs.push(user);
  await e.usersConn.collection("devices").insertOne({ _id: deviceId, user, paymentCodeAt: codeAt });
  await e.Wallet.credit(user, DEVISE, 10_000_000, { mode: MODE });
  return { user, deviceId };
}

async function envoyer({ user, deviceId }, montant, { knownPayee = false, dansLaTransaction = true } = {}) {
  const e = await H.ouvrir();
  const session = await e.txConn.startSession();
  const controle = (enPlus) =>
    assertPaymentCode({ userId: user, deviceId, knownPayee, amount: montant, currency: DEVISE, ...enPlus }, { env });
  try {
    if (!dansLaTransaction) await controle();
    await runWithTransaction(session, async () => {
      const _id = new mongoose.Types.ObjectId();
      await e.Transaction.collection.insertOne(
        {
          _id,
          userId: user,
          flow: "PAYNOVAL_INTERNAL_TRANSFER",
          operationType: "TRANSFER",
          status: "pending",
          amountSource: montant,
          currencySource: DEVISE,
          reference: `bench-${_id}`,
          createdAt: new Date(),
        },
        { session }
      );
      await e.Wallet.reserve(user, DEVISE, montant, { session, mode: MODE });
      if (dansLaTransaction) await controle({ transactionId: _id, session });
    });
    return "passé";
  } catch (error) {
    return error.code || error.message;
  } finally {
    await session.endSession();
  }
}

const compter = (issues) => issues.reduce((total, issue) => ({ ...total, [issue]: (total[issue] || 0) + 1 }), {});
const enBase = async (user) => (await H.ouvrir()).Transaction.collection.countDocuments({ userId: user });

test("⚠️ un code, vingt envois simultanés vers un inconnu : UN seul passe", async () => {
  const c = await compte(new Date());
  const issues = compter(await Promise.all(Array.from({ length: 20 }, () => envoyer(c, 1000))));
  assert.deepEqual(issues, { passé: 1, PAYMENT_CODE_REQUIRED: 19 });
  assert.equal(await enBase(c.user), 1, "un refus n'écrit rien");
});

test("sans code, ou avec un code trop vieux : aucun envoi vers un inconnu", async () => {
  for (const codeAt of [null, new Date(Date.now() - 6 * 60_000)]) {
    const c = await compte(codeAt);
    assert.equal(await envoyer(c, 1000), "PAYMENT_CODE_REQUIRED");
    assert.equal(await enBase(c.user), 0);
  }
});

test("⚠️ bénéficiaire connu : le CUMUL en rafale ne dépasse jamais le seuil", async () => {
  const c = await compte(null);
  const seuil = CODE_THRESHOLDS[DEVISE];
  const issues = compter(await Promise.all(Array.from({ length: 20 }, () => envoyer(c, seuil / 5, { knownPayee: true }))));
  assert.deepEqual(issues, { passé: 5, PAYMENT_CODE_REQUIRED: 15 });
});

test("le code saisi sur le téléphone d'un AUTRE compte ne vaut rien", async () => {
  const voleur = await compte(new Date());
  const victime = await compte(null);
  assert.equal(await envoyer({ user: victime.user, deviceId: voleur.deviceId }, 1000), "PAYMENT_CODE_REQUIRED");
});

test("contrôlé seulement AVANT la transaction, la même rafale passe — la preuve que le test éprouve quelque chose", async () => {
  const c = await compte(new Date());
  const issues = compter(await Promise.all(Array.from({ length: 20 }, () => envoyer(c, 1000, { dansLaTransaction: false }))));
  assert.ok(issues.passé > 1, JSON.stringify(issues));
});
