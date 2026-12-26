"use strict";

/**
 * ============================================================================
 * DÉPÔT, RETRAIT, TRANSFERT EXTERNE : LE TITULAIRE EST PRÉVENU À CHAQUE ÉTAPE
 * ============================================================================
 *
 * ── Le défaut (constaté par l'utilisateur) ─────────────────────────────────
 *
 * Pour un dépôt ou un retrait, AUCUNE notification — ni push, ni in-app, ni
 * e-mail — à aucune étape. `notifyTransactionEvent` exigeait un expéditeur ET
 * un destinataire PayNoval ; une opération externe n'en a qu'un. Il journalisait
 * « sender or receiver missing » et rendait la main.
 *
 * ── Ce que ce fichier verrouille ───────────────────────────────────────────
 *
 * Il EXÉCUTE `notifyTransactionEvent` (et `notifyParties`, le chemin du
 * règlement) avec une base simulée et un publieur qui passe la charge au VRAI
 * contrat d'événement. Il échoue si quelqu'un :
 *   · fait de nouveau taire le dépôt, le retrait ou le transfert externe ;
 *   · notifie une partie absente, ou personne sans le dire ;
 *   · se trompe de type du catalogue pour l'opération et l'étape ;
 *   · change le format de la clé d'idempotence (le rejeu des règlements la
 *     dédoublonne) ou publie hors de la session du mouvement d'argent ;
 *   · masque le numéro de mobile money, ou affiche une carte au-delà de ses
 *     quatre derniers chiffres ;
 *   · écrit « vos fonds sont restitués » quand ils ne l'ont pas été, ou
 *     « 0 FCFA » pour un montant illisible ;
 *   · glisse une adresse e-mail dans la charge ;
 *   · modifie le chemin historique (transfert interne, `claim_locked`).
 *
 * Test **en mémoire** : aucune base, aucun Redis, aucun réseau.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");

const RACINE = path.join(__dirname, "..");
const chemin = (...p) => require.resolve(path.join(RACINE, "src", ...p));

/* -------------------------------------------------------------------------- */
/* Doublures posées AVANT le chargement du service                            */
/* -------------------------------------------------------------------------- */

const publies = [];
const journal = { warn: [], error: [], info: [] };

const { buildPayload } = require(chemin("services", "events", "contract.js"));

require.cache[chemin("services", "events", "publisher.js")] = {
  id: "publisher-doublure",
  loaded: true,
  exports: {
    async publishDomainEvent({ name, aggregateId, payload }, session) {
      const charge = buildPayload(name, payload || {});
      if (!String(aggregateId || "").trim()) throw new Error("EVENT_AGGREGATE_ID_MISSING");
      publies.push({ name, aggregateId, payload: charge, session });
      return { _id: "evt" };
    },
  },
};

/**
 * La doublure rend le document COMPLET quelle que soit la projection — adresse
 * e-mail comprise, comme en base. C'est ce qui rend le test « aucune adresse
 * dans la charge » capable d'échouer : si le service recopiait le document du
 * titulaire, l'adresse apparaîtrait.
 */
const UTILISATEURS = {
  titulaire: {
    _id: "titulaire",
    email: "awa@paynoval.test",
    fullName: "Awa Koné",
    countryCode: "CI",
    preferences: { language: "fr" },
  },
  anglophone: {
    _id: "anglophone",
    email: "john@paynoval.test",
    fullName: "John Smith",
    countryCode: "FR",
    preferences: { language: "en" },
  },
  exp: { _id: "exp", email: "exp@paynoval.test", fullName: "Awa Koné", countryCode: "CI" },
  dest: { _id: "dest", email: "dest@paynoval.test", fullName: "Bob Diallo", countryCode: "CI" },
};

const lectures = [];

function requete(doc, id) {
  return {
    select(champs) {
      lectures.push({ id: String(id), champs });
      return this;
    },
    lean() { return this; },
    session() { return Promise.resolve(doc); },
  };
}

require.cache[chemin("services", "transactions", "shared", "runtime.js")] = {
  id: "runtime-doublure",
  loaded: true,
  exports: {
    User: { findById: (id) => requete(UTILISATEURS[String(id)] || null, id) },
    logger: {
      info: (m, d) => journal.info.push({ m: String(m), d }),
      debug() {},
      warn: (m, d) => journal.warn.push({ m: String(m), d }),
      error: (m, d) => journal.error.push({ m: String(m), d }),
    },
    maybeSessionOpts: (session) => (session ? { session } : {}),
  },
};

const { notifyTransactionEvent } = require(
  chemin("services", "transactions", "transactionNotificationService.js")
);
const { notifyParties } = require(chemin("services", "transactions", "shared", "notifications.js"));
const copy = require(chemin("services", "transactions", "operationNotificationCopy.js"));

/* -------------------------------------------------------------------------- */
/* Transactions types                                                         */
/* -------------------------------------------------------------------------- */

const SESSION = { id: "session-du-mouvement" };

function depot(extra = {}) {
  return {
    _id: { toString: () => "tx-dep" },
    sender: null,
    receiver: "titulaire",
    operationType: "DEPOSIT",
    flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL",
    reference: "PNV-DEP-1",
    amount: 10000,
    transactionFees: 100,
    netAmount: 9900,
    localAmount: 9900,
    senderCurrencySymbol: "XOF",
    localCurrencySymbol: "XOF",
    operator: "orange",
    meta: { externalSource: { phoneNumber: "+2250700495952", operator: "orange" } },
    createdAt: new Date("2026-12-01T10:00:00Z"),
    ...extra,
  };
}

function retrait(extra = {}) {
  return {
    _id: { toString: () => "tx-ret" },
    sender: "titulaire",
    receiver: null,
    operationType: "WITHDRAW",
    flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
    reference: "PNV-RET-1",
    amount: 10000,
    transactionFees: 100,
    netAmount: 9900,
    localAmount: 9900,
    senderCurrencySymbol: "XOF",
    localCurrencySymbol: "XOF",
    fundsReserved: true,
    metadata: { externalRecipient: { phoneNumber: "+2250700495952", operator: "orange" } },
    createdAt: new Date("2026-12-01T10:00:00Z"),
    ...extra,
  };
}

function retraitCarte(extra = {}) {
  return retrait({
    _id: { toString: () => "tx-ret-carte" },
    flow: "PAYNOVAL_TO_CARD_PAYOUT",
    senderCurrencySymbol: "EUR",
    localCurrencySymbol: "EUR",
    amount: 50,
    transactionFees: 1,
    netAmount: 49,
    localAmount: 49,
    metadata: { externalRecipient: { maskedCardNumber: "411111******4242", cardHolder: "Awa Koné" } },
    ...extra,
  });
}

function transfertExterne(extra = {}) {
  return retrait({
    _id: { toString: () => "tx-trf" },
    operationType: "TRANSFER",
    reference: "PNV-TRF-1",
    nameDestinataire: "Moussa Traoré",
    providerStatus: "AWAITING_RECIPIENT_CLAIM",
    metadata: { externalRecipient: { phoneNumber: "+2250102030405", operator: "wave" } },
    ...extra,
  });
}

function interne() {
  return {
    _id: { toString: () => "tx-int" },
    sender: "exp",
    receiver: "dest",
    operationType: "TRANSFER",
    flow: "PAYNOVAL_INTERNAL_TRANSFER",
    reference: "PNV-INT-1",
    amount: 1000,
    localAmount: 1000,
    senderCurrencySymbol: "XOF",
    localCurrencySymbol: "XOF",
    createdAt: new Date("2026-12-01T10:00:00Z"),
  };
}

async function notifier(tx, status, { session = SESSION, viaReglement = false } = {}) {
  publies.length = 0;
  journal.warn.length = 0;
  journal.error.length = 0;
  journal.info.length = 0;

  if (viaReglement) await notifyParties(tx, status, session, "XOF");
  else await notifyTransactionEvent(tx, status, session, "XOF");

  return { evts: [...publies], warn: [...journal.warn], error: [...journal.error] };
}

/** `Intl` fr-FR sépare les milliers par une espace fine insécable. */
const espaces = (s) => String(s).replace(/[   ]/g, " ");

const cle = (s) => crypto.createHash("sha256").update(s).digest("hex");

function uniquePourLeTitulaire(evts, errs) {
  assert.deepEqual(
    errs.map((e) => e.d?.err || e.m),
    [],
    "notification PERDUE (OUTBOX_EVENT_LOST) — charge refusée par le contrat ?"
  );
  assert.equal(evts.length, 1, "une seule partie PayNoval ⇒ une seule demande");
  assert.equal(evts[0].name, "notification.requested.v1");
  return evts[0].payload;
}

/* ══════════════════════════════════════════════════════════════════════════ */
/* 1. DÉPÔT — le destinataire, seul titulaire                                 */
/* ══════════════════════════════════════════════════════════════════════════ */

const DEPOT = [
  ["processing", "DEPOSIT_PENDING", "Dépôt en cours", /Votre dépôt de 10 000 FCFA depuis Orange Money \+225 07 00 49 59 52 est en cours de traitement\. Référence : PNV-DEP-1\./],
  ["confirmed", "DEPOSIT_SUCCEEDED", "Dépôt réussi", /^9 900 FCFA ajoutés à votre solde depuis Orange Money \+225 07 00 49 59 52\. Référence : PNV-DEP-1\.$/],
  ["failed", "DEPOSIT_FAILED", "Dépôt échoué", /n'a pas abouti\. Votre solde n'a pas été crédité\./],
  ["cancelled", "DEPOSIT_CANCELLED", "Dépôt annulé", /a été annulé\. Votre solde n'a pas été crédité\./],
];

for (const [status, type, titre, corps] of DEPOT) {
  test(`dépôt « ${status} » : le destinataire seul, type ${type}`, async () => {
    const { evts, error } = await notifier(depot(), status);
    const p = uniquePourLeTitulaire(evts, error);

    assert.equal(p.recipient, "titulaire");
    assert.equal(p.notificationType, type);
    assert.equal(p.meta.role, "receiver");
    assert.equal(p.title, titre);
    assert.match(espaces(p.message), corps);

    // Le backend choisit son reçu d'après l'opération et le rail.
    assert.equal(p.data.operationType, "DEPOSIT");
    assert.equal(p.data.rail, "mobilemoney");
    assert.equal(p.meta.operationType, "DEPOSIT");
    assert.equal(p.data.meta.operationType, "DEPOSIT");
  });
}

test("dépôt réussi : on met en avant le montant CRÉDITÉ, en cours le montant payé", async () => {
  const reussi = uniquePourLeTitulaire((await notifier(depot(), "confirmed")).evts, []);
  assert.equal(reussi.variables.amount, 9900);
  assert.equal(reussi.data.amount, 9900);
  assert.equal(reussi.data.receipt.targetAmount, 9900);
  assert.equal(reussi.data.receipt.sourceAmount, 10000);
  assert.equal(reussi.data.receipt.fee, 100);
  assert.equal(reussi.data.receipt.balanceCredited, false);

  const enCours = uniquePourLeTitulaire((await notifier(depot(), "processing")).evts, []);
  assert.equal(enCours.variables.amount, 10000);
  assert.equal(enCours.variables.methodLabel, "Orange Money +225 07 00 49 59 52");
});

test("dépôt échoué APRÈS crédit (impossible par la machine à états) : on n'écrit pas « pas crédité »", async () => {
  const p = uniquePourLeTitulaire((await notifier(depot({ beneficiaryCredited: true }), "failed")).evts, []);
  assert.doesNotMatch(p.message, /pas été crédité/);
});

/* ══════════════════════════════════════════════════════════════════════════ */
/* 2. RETRAIT — l'expéditeur seul                                             */
/* ══════════════════════════════════════════════════════════════════════════ */

const RETRAIT = [
  ["initiated", {}, "WITHDRAWAL_PENDING", "Retrait en cours", /^Votre retrait de 10 000 FCFA vers Orange Money \+225 07 00 49 59 52 est en cours de traitement\. Référence : PNV-RET-1\.$/],
  ["confirmed", { fundsCaptured: true }, "WITHDRAWAL_SUCCEEDED", "Retrait effectué", /a été effectué\. Référence : PNV-RET-1\.$/],
  ["failed", { fundsCaptured: true, reversedAt: new Date() }, "WITHDRAWAL_FAILED", "Retrait échoué", /n'a pas abouti : vos fonds sont restitués sur votre solde\./],
  ["cancelled", { reserveReleased: true, cancellationFee: 100 }, "WITHDRAWAL_CANCELLED", "Retrait annulé", /a été annulé : vos fonds sont restitués sur votre solde\. Frais d'annulation : 100 FCFA\. Référence : PNV-RET-1\.$/],
];

for (const [status, etat, type, titre, corps] of RETRAIT) {
  test(`retrait « ${status} » : l'expéditeur seul, type ${type}`, async () => {
    const { evts, error } = await notifier(retrait(etat), status);
    const p = uniquePourLeTitulaire(evts, error);

    assert.equal(p.recipient, "titulaire");
    assert.equal(p.notificationType, type);
    assert.equal(p.meta.role, "sender");
    assert.equal(p.title, titre);
    assert.match(espaces(p.message), corps);
    assert.equal(p.data.operationType, "WITHDRAW");
    assert.equal(p.data.receipt.operationType, "WITHDRAW");
  });
}

test("retrait échoué SANS fonds rendus : ni le message ni le gabarit anglais ne l'affirment", async () => {
  const p = uniquePourLeTitulaire((await notifier(retrait(), "failed")).evts, []);

  assert.doesNotMatch(p.message, /restitués/);
  assert.ok(!("fundsReturned" in p.variables), "la version anglaise « funds returned » serait choisie");
  assert.equal(p.data.receipt.fundsReturned, false);
});

test("retrait échoué AVEC fonds rendus : la variable qui ouvre la phrase anglaise est posée", async () => {
  const p = uniquePourLeTitulaire((await notifier(retrait({ reversedAt: new Date() }), "failed")).evts, []);
  assert.equal(p.variables.fundsReturned, true);
});

test("carte : quatre derniers chiffres SEULEMENT, jamais le BIN ni le numéro masqué", async () => {
  const p = uniquePourLeTitulaire((await notifier(retraitCarte(), "initiated")).evts, []);

  assert.match(espaces(p.message), /vers votre carte •••• 4242/);
  assert.equal(p.data.rail, "card");
  assert.doesNotMatch(JSON.stringify(p), /411111|\*{3}/, "le BIN de la carte a fui dans la charge");
});

test("mobile money : le numéro est affiché EN ENTIER (règle de l'utilisateur), jamais dans le titre", async () => {
  const p = uniquePourLeTitulaire((await notifier(retrait(), "confirmed")).evts, []);

  assert.match(p.message, /\+225 07 00 49 59 52/);
  assert.doesNotMatch(p.message, /•/);
  // Le journal des notifications du backend conserve les titres.
  assert.doesNotMatch(p.title, /\d{2} \d{2}/);
});

test("titulaire anglophone : l'instrument est libellé en anglais pour le gabarit intégré", async () => {
  const tx = retraitCarte({ sender: "anglophone" });
  const p = uniquePourLeTitulaire((await notifier(tx, "confirmed")).evts, []);

  assert.equal(p.variables.methodLabel, "card •••• 4242");
  // Le texte du producteur, lui, reste la référence française.
  assert.equal(p.title, "Retrait effectué");
});

/* ══════════════════════════════════════════════════════════════════════════ */
/* 3. TRANSFERT EXTERNE — l'expéditeur seul, types du transfert               */
/* ══════════════════════════════════════════════════════════════════════════ */

const TRANSFERT = [
  ["initiated", {}, "TRANSACTION_SENT", "Transfert initié", /^Votre transfert de 10 000 FCFA vers Moussa Traoré · Wave \+225 01 02 03 04 05 a été initié\. Moussa Traoré va recevoir un lien par SMS pour accepter l'argent\. Référence : PNV-TRF-1\.$/],
  ["processing", {}, "TRANSACTION_SENT", "Transfert en cours", /est en cours de traitement\./],
  ["confirmed", {}, "TRANSACTION_SENT", "Transfert effectué", /a été effectué\./],
  ["failed", { reversedAt: new Date() }, "TRANSACTION_FAILED", "Transfert échoué", /n'a pas abouti : vos fonds sont restitués sur votre solde\./],
  ["cancelled", { reserveReleased: true }, "TRANSACTION_CANCELLED", "Transfert annulé", /a été annulé : vos fonds sont restitués sur votre solde\./],
];

for (const [status, etat, type, titre, corps] of TRANSFERT) {
  test(`transfert externe « ${status} » : l'expéditeur seul, type ${type}`, async () => {
    const { evts, error } = await notifier(transfertExterne(etat), status);
    const p = uniquePourLeTitulaire(evts, error);

    assert.equal(p.recipient, "titulaire");
    assert.equal(p.notificationType, type);
    assert.equal(p.title, titre);
    assert.match(espaces(p.message), corps);

    // Les gabarits anglais du transfert lisent `recipientName`.
    assert.equal(p.variables.recipientName, "Moussa Traoré · Wave +225 01 02 03 04 05");
    // Un transfert garde ses gabarits d'e-mail : pas de bloc « reçu ».
    assert.ok(!("receipt" in p.data));
    assert.equal(p.data.operationType, "TRANSFER");
    assert.equal(p.data.receiverName, "Moussa Traoré · Wave +225 01 02 03 04 05");
  });
}

test("transfert vers la carte d'un tiers sans nom : « vers la carte •••• 4242 »", async () => {
  const tx = transfertExterne({
    flow: "PAYNOVAL_TO_CARD_PAYOUT",
    nameDestinataire: "Bénéficiaire externe",
    providerStatus: "PROVIDER_SUBMITTED",
    metadata: { externalRecipient: { maskedCardNumber: "•••• 4242" } },
  });
  const p = uniquePourLeTitulaire((await notifier(tx, "confirmed")).evts, []);

  assert.match(espaces(p.message), /vers la carte •••• 4242 a été effectué/);
});

/* ══════════════════════════════════════════════════════════════════════════ */
/* 4. CE QUI NE CHANGE PAS : idempotence, session, échec silencieux interdit  */
/* ══════════════════════════════════════════════════════════════════════════ */

test("règlement (notifyParties) : clé `settlement:` INCHANGÉE — le rejeu reste dédoublonné", async () => {
  const p = uniquePourLeTitulaire((await notifier(depot(), "confirmed", { viaReglement: true })).evts, []);
  assert.equal(p.idempotencyKey, cle("settlement:tx-dep:titulaire:confirmed"));

  const sansPortee = uniquePourLeTitulaire((await notifier(retrait(), "initiated")).evts, []);
  assert.equal(sansPortee.idempotencyKey, cle("tx-ret:titulaire:initiated"));
});

test("la demande est publiée DANS la session du mouvement d'argent", async () => {
  const { evts } = await notifier(retrait(), "initiated");
  assert.equal(evts[0].session, SESSION);
});

test("aucune partie PayNoval : rien n'est publié, et c'est journalisé", async () => {
  const { evts, warn } = await notifier(depot({ receiver: null }), "confirmed");

  assert.equal(evts.length, 0);
  assert.ok(warn.some((w) => /aucune partie PayNoval/.test(w.m)), "absence de destinataire tue en silence");
});

test("titulaire introuvable en base : rien n'est publié, et c'est journalisé", async () => {
  const { evts, warn } = await notifier(depot({ receiver: "inconnu" }), "confirmed");

  assert.equal(evts.length, 0);
  assert.ok(warn.some((w) => /titulaire introuvable/.test(w.m)));
});

test("montant illisible : la phrase se tait, jamais « 0 FCFA »", async () => {
  const tx = retrait({ amount: null, netAmount: null, localAmount: null, transactionFees: null });
  const p = uniquePourLeTitulaire((await notifier(tx, "initiated")).evts, []);

  assert.equal(espaces(p.message), "Votre retrait vers Orange Money +225 07 00 49 59 52 est en cours de traitement. Référence : PNV-RET-1.");
  assert.ok(!("amount" in p.variables));
  assert.equal(p.data.amount, null);
  assert.doesNotMatch(espaces(JSON.stringify(p)), /0 FCFA/);
});

test("aucune adresse e-mail dans la charge d'une opération externe", async () => {
  for (const [tx, status] of [[depot(), "confirmed"], [retrait(), "failed"], [transfertExterne(), "initiated"]]) {
    const p = uniquePourLeTitulaire((await notifier(tx, status)).evts, []);
    assert.doesNotMatch(JSON.stringify(p), /@/);
  }

  // Le titulaire est même chargé SANS son adresse.
  await notifier(depot(), "confirmed");
  assert.ok(lectures.every((l) => !/email/.test(l.champs) || l.id !== "titulaire"));
});

test("Tx-Core ne choisit toujours AUCUN canal", async () => {
  const p = uniquePourLeTitulaire((await notifier(depot(), "processing")).evts, []);
  assert.ok(!("channels" in p));
});

/* ══════════════════════════════════════════════════════════════════════════ */
/* 5. LE CHEMIN HISTORIQUE EST INCHANGÉ                                       */
/* ══════════════════════════════════════════════════════════════════════════ */

test("transfert interne : les deux comptes, mêmes textes, mêmes métadonnées", async () => {
  const { evts, error } = await notifier(interne(), "confirmed");

  assert.equal(error.length, 0);
  assert.equal(evts.length, 2);

  const parRole = Object.fromEntries(evts.map((e) => [e.payload.meta.role, e.payload]));

  assert.equal(parRole.sender.notificationType, "TRANSACTION_SENT");
  assert.equal(parRole.receiver.notificationType, "TRANSACTION_RECEIVED");
  assert.equal(parRole.sender.title, "Transfert confirmé");
  assert.equal(espaces(parRole.sender.message), "Votre transfert de 1 000 FCFA vers Bob Diallo a été confirmé. Référence: PNV-INT-1.");
  assert.equal(espaces(parRole.receiver.message), "Vous avez reçu 1 000 FCFA de Awa Koné. Référence: PNV-INT-1.");

  // Aucun champ ajouté au chemin historique.
  assert.deepEqual(Object.keys(parRole.sender.meta).sort(), ["category", "legacyType", "reference", "role", "status", "txId", "type"]);
  assert.ok(!("operationType" in parRole.sender.data));
});

test("claim_locked : l'expéditeur seul, comme avant", async () => {
  const { evts } = await notifier(transfertExterne(), "claim_locked", { session: null });

  assert.equal(evts.length, 1);
  assert.equal(evts[0].payload.title, "Lien de transfert bloqué");
  // Le compte du bénéficiaire n'est pas chargé : son nom vient de la transaction.
  assert.match(espaces(evts[0].payload.message), /votre transfert de .* vers Moussa Traoré\./);
  assert.equal(evts[0].payload.data.receiverName, "Moussa Traoré");
  assert.equal(evts[0].payload.notificationType, "TRANSACTION_SENT");
});

/* ══════════════════════════════════════════════════════════════════════════ */
/* 6. LOGIQUE PURE                                                            */
/* ══════════════════════════════════════════════════════════════════════════ */

test("qui notifier : interne, titulaire, personne", () => {
  assert.deepEqual(copy.resolveNotificationParties({ senderId: "a", receiverId: "b" }), { mode: "legacy" });
  assert.deepEqual(copy.resolveNotificationParties({ senderId: "a", receiverId: null }), { mode: "holder", role: "sender" });
  assert.deepEqual(copy.resolveNotificationParties({ senderId: null, receiverId: "b" }), { mode: "holder", role: "receiver" });
  assert.deepEqual(copy.resolveNotificationParties({ senderId: null, receiverId: null }), { mode: "none" });
  assert.deepEqual(copy.resolveNotificationParties({ senderId: "a", senderOnly: true }), { mode: "legacy" });
});

test("opération : le type déclaré fait foi ; l'historique ne devine pas un retrait", () => {
  assert.equal(copy.operationOf({ operationType: "DEPOSIT", flow: "MOBILEMONEY_COLLECTION_TO_PAYNOVAL" }), "DEPOSIT");
  assert.equal(copy.operationOf({ operationType: "WITHDRAW", flow: "PAYNOVAL_TO_CARD_PAYOUT" }), "WITHDRAW");
  assert.equal(copy.operationOf({ operationType: "TRANSFER", flow: "PAYNOVAL_TO_CARD_PAYOUT" }), "TRANSFER");
  assert.equal(copy.operationOf({ operationType: null, flow: "CARD_TOPUP_TO_PAYNOVAL" }), "DEPOSIT");
  assert.equal(copy.operationOf({ operationType: null, flow: "PAYNOVAL_TO_MOBILEMONEY_PAYOUT" }), "TRANSFER");
  assert.equal(copy.operationOf({ operationType: "TRANSFER", flow: "PAYNOVAL_INTERNAL_TRANSFER" }), null);
});

test("numéro mis en forme comme dans l'application", () => {
  assert.equal(copy.formatPhoneFull("+2250700495952"), "+225 07 00 49 59 52");
  assert.equal(copy.formatPhoneFull("+22370123456"), "+223 70 12 34 56");
  assert.equal(copy.formatPhoneFull("0700495952"), "07 00 49 59 52");
  assert.equal(copy.formatPhoneFull(""), "");
});
