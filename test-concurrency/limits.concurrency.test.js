"use strict";

/**
 * ============================================================================
 * MÊME COMPTE, MÊME INSTANT — `NO LIMIT OVERFLOW` (2026-12-23)
 * ============================================================================
 *
 * Vingt envois lancés au même instant lisent tous « rien n'est encore parti » et
 * passent le premier contrôle. Le plafond est donc revérifié DANS la transaction
 * qui réserve l'argent, après l'écriture du portefeuille : MongoDB rejoue la
 * perdante, qui voit alors la gagnante. Deux plafonds éprouvés : celui d'un
 * nouveau téléphone (24 h) et le plafond journalier ordinaire.
 *
 * Exercé ici : le vrai service, les vrais modèles, un vrai conflit d'écriture.
 * Le portefeuille couvre TOUTE la rafale : seul le plafond peut refuser.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const H = require("./lib/harness");
const { runWithTransaction } = require("../src/utils/transactionRunner");
const { createLimitService } = require("../src/services/limits/limitService");

const DEVISE = "XOF";
const MODE = "live";
const utilisateurs = [];

before(async () => {
  await H.ouvrir();
  await H.verifierIndex();
});

after(async () => {
  const e = await H.ouvrir();
  await e.Transaction.collection.deleteMany({ userId: { $in: utilisateurs } });
  await e.usersConn.collection("users").deleteMany({ _id: { $in: utilisateurs } });
  await H.nettoyer({ userIds: utilisateurs });
  await H.fermer();
});

async function compte({ depuisMs, solde }) {
  const e = await H.ouvrir();
  const user = new mongoose.Types.ObjectId();
  utilisateurs.push(user);
  await e.usersConn.collection("users").insertOne({
    _id: user,
    currency: DEVISE,
    newPhoneSince: depuisMs === null ? null : new Date(Date.now() - depuisMs),
    newPhoneUntil: depuisMs === null ? null : new Date(Date.now() - depuisMs + 24 * 3600e3),
  });
  await e.Wallet.credit(user, DEVISE, solde, { mode: MODE });
  return user;
}

/** Une initiation réduite à ce qui compte : la transaction, la réserve, le contrôle. */
async function envoyer(service, user, montant, { controle = true } = {}) {
  const e = await H.ouvrir();
  const session = await e.txConn.startSession();
  try {
    return await runWithTransaction(session, async () => {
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
      if (controle) {
        await service.assertWithinLimits({
          userId: user,
          operation: "TRANSFER",
          rail: "paynoval",
          currency: DEVISE,
          amount: montant,
          transactionId: _id,
          session,
        });
      }
      return _id;
    });
  } finally {
    await session.endSession();
  }
}

const sorti = async (user) => {
  const e = await H.ouvrir();
  const rows = await e.Transaction.collection.find({ userId: user }).toArray();
  return rows.reduce((somme, tx) => somme + tx.amountSource, 0);
};

const RAFALES = [
  { nom: "nouveau téléphone", n: 20, montant: 90_000, plafond: 200_000, depuisMs: 60_000, code: "LIMIT_NEW_PHONE" },
  { nom: "nouveau téléphone", n: 50, montant: 30_000, plafond: 200_000, depuisMs: 60_000, code: "LIMIT_NEW_PHONE" },
  { nom: "plafond journalier", n: 20, montant: 1_000_000, plafond: 5_000_000, depuisMs: null, code: "LIMIT_ROLLING_24H" },
];

for (const { nom, n, montant, plafond, depuisMs, code } of RAFALES) {
  test(`${nom} : ${n} envois simultanés de ${montant}`, async () => {
    const service = createLimitService();
    const user = await compte({ depuisMs, solde: n * montant });

    const avant = await Promise.all(
      Array.from({ length: n }, () =>
        service.checkLimit({ userId: user, operation: "TRANSFER", rail: "paynoval", currency: DEVISE, amount: montant })
      )
    );
    assert.ok(avant.every((v) => v.allowed), "le premier contrôle, seul, laisse tout passer");

    const r = await H.rafale(n, () => envoyer(service, user, montant));
    console.log(H.resumer(r, `${nom} · N=${n} · ${montant} ${DEVISE}`));

    assert.equal(r.nbReussites, Math.floor(plafond / montant));
    assert.ok((await sorti(user)) <= plafond, "le total sorti dépasse le plafond");
    assert.ok(r.echecsBruts.every((err) => err.code === code), "refus pour une autre raison que le plafond");
  });
}

test("sans ce contrôle, la même rafale vide le compte — la preuve que le test éprouve quelque chose", async () => {
  const user = await compte({ depuisMs: 60_000, solde: 20 * 90_000 });
  await H.rafale(20, () => envoyer(null, user, 90_000, { controle: false }));
  assert.equal(await sorti(user), 20 * 90_000);
});

test("téléphone reconnu depuis plus de 24 h : aucun envoi n'est retenu", async () => {
  const service = createLimitService();
  const user = await compte({ depuisMs: 24 * 3600e3 + 1000, solde: 10 * 90_000 });
  const r = await H.rafale(10, () => envoyer(service, user, 90_000));
  assert.equal(r.nbReussites, 10);
});
