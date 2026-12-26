"use strict";

/**
 * Dépôt et retrait mobile money : le numéro du COMPTE, et lui seul (décision de
 * l'utilisateur du 2026-12-26 ; le retrait l'était depuis le 2026-11-04). Un
 * autre numéro, c'est un transfert.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  assertDepositFromOwnPhone,
  assertWithdrawalToOwnPhone,
  registeredPhoneE164,
} = require("../src/services/transactions/withdrawOwnership");
const { enforceDepositPhoneTrust } = require("../src/services/risk/depositPhoneTrust");
const { requireAccountHolderName } = require("../src/services/payoutRecipients/payoutRecipientName");
const runtime = require("../src/services/transactions/shared/runtime");

const user = { phone: "0700495952", country: "cote d'ivoire", mobiles: [{ numero: "0102030405", country: "CI" }] };
const base = { operationType: "WITHDRAW", isMobileMoneyPayout: true, payoutCountry: "CI", user };

const codeOf = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err.code;
  }
};

test("retrait vers le numéro du compte : accepté, quelle que soit l'écriture", () => {
  for (const phone of ["0700495952", "+2250700495952", "+225 07 00 49 59 52"]) {
    assert.equal(codeOf(() => assertWithdrawalToOwnPhone({ ...base, recipientPhone: phone })), null, phone);
  }
});

test("retrait vers un AUTRE numéro : refusé", () => {
  assert.equal(codeOf(() => assertWithdrawalToOwnPhone({ ...base, recipientPhone: "0700000001" })), "WITHDRAW_PHONE_NOT_OWNER");
});

test("un numéro mobile money simplement ENREGISTRÉ ne vaut pas le numéro du compte", () => {
  assert.equal(codeOf(() => assertWithdrawalToOwnPhone({ ...base, recipientPhone: "0102030405" })), "WITHDRAW_PHONE_NOT_OWNER");
  assert.equal(registeredPhoneE164({ mobiles: user.mobiles, country: "CI" }), "");
});

test("échec en fermeture : numéro du compte inconnu ou numéro de retrait illisible", () => {
  assert.equal(
    codeOf(() => assertWithdrawalToOwnPhone({ ...base, user: { country: "CI" }, recipientPhone: "0700495952" })),
    "WITHDRAW_OWN_PHONE_UNKNOWN"
  );
  assert.equal(codeOf(() => assertWithdrawalToOwnPhone({ ...base, recipientPhone: "abc" })), "WITHDRAW_PHONE_INVALID");
});

test("un transfert vers un tiers ou un retrait carte n'est pas concerné", () => {
  assert.equal(codeOf(() => assertWithdrawalToOwnPhone({ ...base, operationType: "TRANSFER", recipientPhone: "0700000001" })), null);
  assert.equal(codeOf(() => assertWithdrawalToOwnPhone({ ...base, isMobileMoneyPayout: false, recipientPhone: "" })), null);
});

test("le contrôle est fait AVANT toute réservation d'argent", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "src", "services", "transactions", "handlers", "initiateExternalTransactions.js"),
    "utf8"
  );
  const check = src.indexOf("assertWithdrawalToOwnPhone({");
  const reserve = src.indexOf("fundsReserved: true");
  assert.ok(check > 0, "contrôle absent");
  assert.ok(reserve > check, "le contrôle doit précéder la réservation");
});

/* ── DÉPÔT (2026-12-26) ─────────────────────────────────────────────────── */

const deposit = { isMobileMoneyCollection: true, payerCountry: "CI", user };

test("dépôt depuis le numéro du compte : accepté, quelle que soit l'écriture", () => {
  for (const phone of ["0700495952", "+2250700495952", "+225 07 00 49 59 52"]) {
    assert.equal(codeOf(() => assertDepositFromOwnPhone({ ...deposit, payerPhone: phone })), null, phone);
  }
});

test("dépôt depuis un AUTRE numéro, même enregistré : refusé", () => {
  for (const phone of ["0700000001", "0102030405"]) {
    assert.equal(codeOf(() => assertDepositFromOwnPhone({ ...deposit, payerPhone: phone })), "DEPOSIT_PHONE_NOT_OWNER", phone);
  }
});

test("dépôt, échec en fermeture : numéro du compte inconnu ou numéro illisible", () => {
  assert.equal(codeOf(() => assertDepositFromOwnPhone({ ...deposit, user: { country: "CI" }, payerPhone: "0700495952" })), "DEPOSIT_OWN_PHONE_UNKNOWN");
  assert.equal(codeOf(() => assertDepositFromOwnPhone({ ...deposit, payerPhone: "abc" })), "DEPOSIT_PHONE_INVALID");
});

test("dépôt par carte ou Interac : non concerné", () => {
  assert.equal(codeOf(() => assertDepositFromOwnPhone({ ...deposit, isMobileMoneyCollection: false, payerPhone: "" })), null);
});

test("garde de la route : le numéro du compte seulement, sans registre ni code SMS", async () => {
  const body = (extra) => ({ funds: "mobilemoney", destination: "paynoval", txType: "DEPOSIT", country: "CI", ...extra });
  const run = (extra) => enforceDepositPhoneTrust({ userId: "u1", user, body: body(extra) });

  assert.equal((await run({ phoneNumber: "0700495952" })).phoneE164, "+2250700495952");
  await assert.rejects(run({ phoneNumber: "0700000001" }), { code: "DEPOSIT_PHONE_NOT_OWNER", status: 403 });
  await assert.rejects(
    run({ txType: "WITHDRAW", funds: "paynoval", destination: "mobilemoney", phoneNumber: "0700000001" }),
    { code: "WITHDRAW_PHONE_NOT_OWNER" }
  );
  // Un TRANSFERT vers un autre numéro reste permis : c'est fait pour cela.
  const transfer = await run({ txType: "TRANSFER", funds: "paynoval", destination: "mobilemoney", phoneNumber: "0700000001" });
  assert.equal(transfer.applique, false);
});

test("vérification par code : numéro du compte de confiance, autre numéro refusé, aucun SMS", async () => {
  const { answerForAccountPhone } = require("../src/routes/depositPhoneVerification.routes");
  runtime.overrideModels({ User: { findById: () => ({ select: () => ({ lean: async () => user }) }) } });
  try {
    const call = async (phoneNumber) => {
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
      await answerForAccountPhone({ method: "POST", user: { _id: "u1" }, body: { phoneNumber, country: "CI" } }, res, assert.fail);
      return res;
    };
    assert.equal((await call("0700495952")).body.data.trusted, true);
    const other = await call("0700000001");
    assert.equal(other.statusCode, 403);
    assert.equal(other.body.code, "DEPOSIT_PHONE_NOT_OWNER");
    assert.match(other.body.error, /numéro de votre compte/);
  } finally {
    runtime.restoreModels();
  }
  const routes = fs.readFileSync(path.join(__dirname, "../src/routes/depositPhoneVerification.routes.js"), "utf8");
  assert.equal(routes.split("  answerForAccountPhone\n);").length - 1, 3, "les trois routes passent par la règle");
});

test("nom envoyé à l'opérateur : le titulaire, jamais « Source externe » ni un nom du corps", () => {
  assert.equal(requireAccountHolderName({ fullName: "Awa Koné" }, "dépôt"), "Awa Koné");
  assert.equal(codeOf(() => requireAccountHolderName({}, "dépôt")), "ACCOUNT_NAME_MISSING");

  const src = fs.readFileSync(path.join(__dirname, "../src/services/transactions/handlers/initiateExternalTransactions.js"), "utf8");
  const inbound = src.slice(src.indexOf("async function initiateInboundExternal"));
  const check = inbound.indexOf("assertDepositFromOwnPhone({");
  assert.ok(check > 0 && check < inbound.indexOf("Transaction.create"), "le contrôle précède toute écriture");
  assert.match(inbound, /isMobileMoneyCollection\s*\?\s*requireAccountHolderName\(receiverUser/);
  assert.match(inbound, /senderName: payerName,/);
  assert.doesNotMatch(inbound, /"Source externe"/);
});
