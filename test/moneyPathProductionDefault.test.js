"use strict";

/**
 * Chemin de l'argent : fail-closed par défaut EN PRODUCTION (2026-12-29).
 *
 * Idempotence et code de paiement doivent être exigés sur un serveur déployé
 * même si la variable est oubliée, et rester souples en développement et en
 * test. Une variable explicite l'emporte toujours. Si ce test repasse au vert
 * après un retour en arrière, une production sans la variable laisserait créer
 * un virement sans clé, ou un paiement sans code.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { isPaymentCodeEnforced } = require("../src/services/security/paymentCode");
const { idempotencyIsRequired } = require("../src/middleware/idempotency");

test("code de paiement : exigé par défaut en production, souple ailleurs", () => {
  assert.equal(isPaymentCodeEnforced({}), false);
  assert.equal(isPaymentCodeEnforced({ NODE_ENV: "development" }), false);
  assert.equal(isPaymentCodeEnforced({ NODE_ENV: "production" }), true);
  // Une variable explicite l'emporte toujours, dans les deux sens.
  assert.equal(isPaymentCodeEnforced({ NODE_ENV: "production", PAYMENT_CODE_ENFORCED: "false" }), false);
  assert.equal(isPaymentCodeEnforced({ NODE_ENV: "development", PAYMENT_CODE_ENFORCED: "true" }), true);
});

test("idempotence : exigée par défaut en production, souple ailleurs", () => {
  const savedEnv = process.env.NODE_ENV;
  const savedReq = process.env.IDEMPOTENCY_REQUIRED;
  try {
    delete process.env.IDEMPOTENCY_REQUIRED;

    process.env.NODE_ENV = "development";
    assert.equal(idempotencyIsRequired(), false);

    process.env.NODE_ENV = "production";
    assert.equal(idempotencyIsRequired(), true);

    // Explicitement coupée en production : on respecte le choix.
    process.env.IDEMPOTENCY_REQUIRED = "false";
    assert.equal(idempotencyIsRequired(), false);
  } finally {
    if (savedEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedEnv;
    if (savedReq === undefined) delete process.env.IDEMPOTENCY_REQUIRED;
    else process.env.IDEMPOTENCY_REQUIRED = savedReq;
  }
});
