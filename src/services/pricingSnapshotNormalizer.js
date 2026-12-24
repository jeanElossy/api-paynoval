"use strict";

function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function upper(v) {
  return String(v || "").trim().toUpperCase();
}

/**
 * ⚠️ Arrondi délégué à `utils/money` depuis le 2026-09-16 : ce fichier portait
 * sa propre copie, avec une liste de devises sans décimale plus courte que
 * celle des autres couches (voir l'en-tête de `utils/money.js`).
 */
const { roundMoney } = require("../utils/money");

/**
 * Mesure et sens de la marge de change, recopiés SANS valeur de repli.
 *
 * Ce normalisateur reconstruit `fxRevenue` champ par champ : tout champ qu'il
 * ne nomme pas disparaît. Depuis le 2026-09-16 le moteur rend une marge SIGNÉE
 * (une perte n'est plus un zéro) ; sans ces lignes elle s'arrêtait ici, avant
 * d'atteindre la transaction. Absent reste absent (`null`) — un devis ancien ne
 * doit pas se mettre à affirmer « marge mesurée, aucune perte ».
 */
function sensDeLaMarge(fx = {}) {
  const signe = Number(fx?.signedAmount);

  return {
    measured: typeof fx?.measured === "boolean" ? fx.measured : null,
    signedAmount:
      fx?.signedAmount === null || fx?.signedAmount === undefined || !Number.isFinite(signe)
        ? null
        : signe,
    favorsCustomer: typeof fx?.favorsCustomer === "boolean" ? fx.favorsCustomer : null,
  };
}

function normalizePricingSnapshot(pricingSnapshot = {}) {
  const request = pricingSnapshot?.request || {};
  const result = pricingSnapshot?.result || {};

  const fromCurrency = upper(request.fromCurrency);
  const toCurrency = upper(request.toCurrency);

  const grossFrom = roundMoney(toNum(result.grossFrom, 0), fromCurrency);
  const fee = roundMoney(toNum(result.fee, 0), fromCurrency);
  const netFrom = roundMoney(toNum(result.netFrom, 0), fromCurrency);
  const netTo = roundMoney(toNum(result.netTo, 0), toCurrency);

  const marketRate =
    result.marketRate != null ? Number(result.marketRate) : null;
  const appliedRate =
    result.appliedRate != null ? Number(result.appliedRate) : null;

  const feeRevenueTreasuryCurrency = upper(
    result?.feeRevenue?.treasuryCurrency || result?.feeRevenue?.adminCurrency || "CAD"
  );

  const fxRevenueTreasuryCurrency = upper(
    result?.fxRevenue?.treasuryCurrency || result?.fxRevenue?.adminCurrency || "CAD"
  );

  const feeRevenue = {
    systemType: "FEES_TREASURY",
    sourceCurrency: upper(result?.feeRevenue?.sourceCurrency || fromCurrency),
    amount: roundMoney(
      toNum(result?.feeRevenue?.amount, fee),
      upper(result?.feeRevenue?.sourceCurrency || fromCurrency)
    ),
    treasuryCurrency: feeRevenueTreasuryCurrency,
    amountInTreasuryCurrency: roundMoney(
      toNum(
        result?.feeRevenue?.amountInTreasuryCurrency,
        result?.feeRevenue?.amountCAD
      ),
      feeRevenueTreasuryCurrency
    ),
    conversionRateToTreasury: toNum(
      result?.feeRevenue?.conversionRateToTreasury,
      result?.feeRevenue?.conversionRateToCAD
    ),
    calculatedAt:
      result?.feeRevenue?.calculatedAt || new Date().toISOString(),
  };

  const fxRevenue = {
    systemType: "FX_MARGIN_TREASURY",
    toCurrency: upper(result?.fxRevenue?.toCurrency || toCurrency),
    amount: roundMoney(
      toNum(result?.fxRevenue?.amount, 0),
      upper(result?.fxRevenue?.toCurrency || toCurrency)
    ),
    rawAmount: toNum(result?.fxRevenue?.rawAmount, 0),
    ...sensDeLaMarge(result?.fxRevenue),
    idealNetTo: roundMoney(
      toNum(result?.fxRevenue?.idealNetTo, 0),
      upper(result?.fxRevenue?.toCurrency || toCurrency)
    ),
    actualNetTo: roundMoney(
      toNum(result?.fxRevenue?.actualNetTo, 0),
      upper(result?.fxRevenue?.toCurrency || toCurrency)
    ),
    treasuryCurrency: fxRevenueTreasuryCurrency,
    amountInTreasuryCurrency: roundMoney(
      toNum(
        result?.fxRevenue?.amountInTreasuryCurrency,
        result?.fxRevenue?.amountCAD
      ),
      fxRevenueTreasuryCurrency
    ),
    conversionRateToTreasury: toNum(
      result?.fxRevenue?.conversionRateToTreasury,
      result?.fxRevenue?.conversionRateToCAD
    ),
    calculatedAt:
      result?.fxRevenue?.calculatedAt || new Date().toISOString(),
  };

  return {
    request: {
      ...request,
      fromCurrency,
      toCurrency,
    },
    result: {
      ...result,
      grossFrom,
      fee,
      netFrom,
      netTo,
      marketRate,
      appliedRate,
      feeRevenue,
      fxRevenue,
    },
    ruleApplied: pricingSnapshot?.ruleApplied || null,
    fxRuleApplied: pricingSnapshot?.fxRuleApplied || null,
    debug: pricingSnapshot?.debug || null,
  };
}

function buildTreasuryRevenueBreakdown(pricingSnapshot = {}) {
  const snap = normalizePricingSnapshot(pricingSnapshot);

  const feeRevenue = {
    systemType: "FEES_TREASURY",
    sourceAmount: roundMoney(
      snap?.result?.feeRevenue?.amount || snap?.result?.fee || 0,
      snap?.result?.feeRevenue?.sourceCurrency || snap?.request?.fromCurrency
    ),
    sourceCurrency:
      snap?.result?.feeRevenue?.sourceCurrency || snap?.request?.fromCurrency || null,
    treasuryAmount: roundMoney(
      snap?.result?.feeRevenue?.amountInTreasuryCurrency || 0,
      snap?.result?.feeRevenue?.treasuryCurrency || "CAD"
    ),
    treasuryCurrency:
      snap?.result?.feeRevenue?.treasuryCurrency || "CAD",
    conversionRateToTreasury:
      snap?.result?.feeRevenue?.conversionRateToTreasury || 0,
  };

  const fxRevenue = {
    systemType: "FX_MARGIN_TREASURY",
    sourceAmount: roundMoney(
      snap?.result?.fxRevenue?.amount || 0,
      snap?.result?.fxRevenue?.toCurrency || snap?.request?.toCurrency
    ),
    sourceCurrency:
      snap?.result?.fxRevenue?.toCurrency || snap?.request?.toCurrency || null,
    treasuryAmount: roundMoney(
      snap?.result?.fxRevenue?.amountInTreasuryCurrency || 0,
      snap?.result?.fxRevenue?.treasuryCurrency || "CAD"
    ),
    treasuryCurrency:
      snap?.result?.fxRevenue?.treasuryCurrency || "CAD",
    conversionRateToTreasury:
      snap?.result?.fxRevenue?.conversionRateToTreasury || 0,
    idealNetTo: roundMoney(
      snap?.result?.fxRevenue?.idealNetTo || 0,
      snap?.result?.fxRevenue?.toCurrency || snap?.request?.toCurrency
    ),
    actualNetTo: roundMoney(
      snap?.result?.fxRevenue?.actualNetTo || 0,
      snap?.result?.fxRevenue?.toCurrency || snap?.request?.toCurrency
    ),
    rawAmount: toNum(snap?.result?.fxRevenue?.rawAmount, 0),
    ...sensDeLaMarge(snap?.result?.fxRevenue),
  };

  return {
    feeRevenue,
    fxRevenue,
    totals: {
      feeTreasuryAmount: feeRevenue.treasuryAmount,
      feeTreasuryCurrency: feeRevenue.treasuryCurrency,
      fxTreasuryAmount: fxRevenue.treasuryAmount,
      fxTreasuryCurrency: fxRevenue.treasuryCurrency,
    },
    marketRate: snap?.result?.marketRate ?? null,
    appliedRate: snap?.result?.appliedRate ?? null,
  };
}

module.exports = {
  normalizePricingSnapshot,
  buildTreasuryRevenueBreakdown,
  roundMoney,
};