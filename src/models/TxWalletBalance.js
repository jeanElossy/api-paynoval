// File: models/TxWalletBalance.js

"use strict";

const { normalizeAccountCurrency } = require("../utils/currency");

const mongoose = require("mongoose");
const logger = require("../utils/logger");
const {
  ACCOUNT_MODES,
  MODE_VALUES,
  requireMode,
} = require("../utils/accountMode");

/**
 * ============================================================================
 * LE MODE EST EXIGÉ À CHAQUE MOUVEMENT DE PORTEFEUILLE
 * ============================================================================
 *
 * Toute opération qui modifie un solde reçoit `opts.mode` ("live" | "sandbox")
 * et ne touche QUE le portefeuille de ce mode. Un portefeuille d'un autre mode
 * n'est jamais modifié : la requête ne le trouve pas, et `ensureWallet` lève
 * `MODE_MISMATCH` au lieu de laisser l'index unique répondre par un E11000
 * incompréhensible.
 *
 * Un mode absent LÈVE (règle B.2) : c'est ce qui garantit qu'aucun appelant
 * oublié ne déplace de l'argent sans avoir dit dans quel monde il opère.
 *
 * Le filtre « live » est `$ne: "sandbox"` et non une égalité : un portefeuille
 * antérieur à la migration n'a pas de champ `mode`, et c'est un portefeuille
 * de production (voir `utils/accountMode.liveOnlyFilter`).
 */
/**
 * Un solde insuffisant est un refus, pas une panne : 422 et un code stable, pour
 * que le client affiche la vraie raison au lieu d'une erreur interne, et qu'un
 * envoi ne passe pas pour « incertain ».
 */
function insufficientFunds(message) {
  const err = new Error(message);
  err.status = 422;
  err.statusCode = 422;
  err.expose = true;
  err.code = "INSUFFICIENT_FUNDS";
  return err;
}

function splitModeOpts(opts = {}, operation = "portefeuille") {
  const { mode, ...queryOpts } = opts || {};
  const resolved = requireMode(mode, `TxWalletBalance.${operation}`);

  return {
    mode: resolved,
    modeMatch:
      resolved === ACCOUNT_MODES.SANDBOX
        ? { mode: ACCOUNT_MODES.SANDBOX }
        : { mode: { $ne: ACCOUNT_MODES.SANDBOX } },
    queryOpts,
  };
}

function walletModeOf(doc) {
  return doc?.mode === ACCOUNT_MODES.SANDBOX
    ? ACCOUNT_MODES.SANDBOX
    : ACCOUNT_MODES.LIVE;
}

function modeMismatchError(userId, currency, expected, actual) {
  const err = new Error(
    `Portefeuille ${currency} de ${userId} en mode ${actual}, opération en mode ${expected} : refusé.`
  );
  err.code = "MODE_MISMATCH";
  err.status = 403;
  err.statusCode = 403;
  return err;
}

/**
 * ============================================================================
 * UNE DEVISE ILLISIBLE ARRÊTE L'OPÉRATION — ELLE NE VAUT PLUS « CAD »
 * ============================================================================
 *
 * Cette fonction rendait `"CAD"` quand la devise était vide ou absente. Elle est
 * appelée **en tête de chaque opération de portefeuille** — réserver, capturer,
 * libérer, créditer, débiter (voir les appels plus bas dans ce fichier). Un
 * appelant qui passait une devise vide voyait donc son opération s'exécuter
 * **sur le portefeuille CAD**, sans erreur, sans trace, sans que rien ne le
 * distingue d'une opération légitime.
 *
 * Ce n'est pas un défaut d'affichage : c'est un mouvement d'argent sur le
 * mauvais compte.
 *
 * La règle B.2 est explicite : *une donnée financière absente, illisible ou
 * incohérente ARRÊTE l'opération avec une erreur explicite ; elle ne prend
 * jamais de valeur par défaut.* Et ce dépôt le faisait déjà ailleurs —
 * `services/ledgerService.js` (`normalizeCurrency`) et `services/transactions.js`
 * **lèvent** tous les deux sur le même cas. Ce fichier était l'exception.
 *
 * ⚠️ Les ALIAS restent : `FCFA`/`CFA` → `XOF`, `$CAD` → `CAD`. Ce sont des
 * écritures différentes d'une devise **connue**, pas des valeurs manquantes.
 * Les normaliser est correct ; en inventer une ne l'est pas.
 *
 * ⚠️ Les valeurs par défaut des HELPERS (`currencyDecimals(currency = "CAD")`,
 * `roundCurrencyAmount(amount, currency = "CAD")`) sont conservées : elles
 * servent à formater un nombre, pas à désigner un compte. Ne pas confondre les
 * deux — c'est précisément la confusion qui a produit ce défaut.
 */
function normCurrency(v) {
  return normalizeAccountCurrency(v);
}


function currencyDecimals(currency = "CAD") {
  return ["XOF", "XAF", "JPY"].includes(normCurrency(currency)) ? 0 : 2;
}

function normalizeNumber(amount) {
  if (amount == null) return 0;

  if (typeof amount === "number") {
    return Number.isFinite(amount) ? amount : 0;
  }

  if (typeof amount === "string") {
    const n = Number(amount);
    return Number.isFinite(n) ? n : 0;
  }

  if (typeof amount === "object") {
    if (typeof amount.$numberDecimal === "string") {
      const n = Number(amount.$numberDecimal);
      return Number.isFinite(n) ? n : 0;
    }

    if (typeof amount.$numberInt === "string") {
      const n = Number(amount.$numberInt);
      return Number.isFinite(n) ? n : 0;
    }

    if (typeof amount.$numberLong === "string") {
      const n = Number(amount.$numberLong);
      return Number.isFinite(n) ? n : 0;
    }

    if (typeof amount.toString === "function") {
      const n = Number(amount.toString());
      return Number.isFinite(n) ? n : 0;
    }
  }

  return 0;
}

function roundCurrencyAmount(amount, currency = "CAD") {
  const n = normalizeNumber(amount);
  return Number(n.toFixed(currencyDecimals(currency)));
}

function toFixedAmount(amount, currency = "CAD") {
  const n = normalizeNumber(amount);
  const decimals = currencyDecimals(currency);
  return mongoose.Types.Decimal128.fromString(n.toFixed(decimals));
}

function ensurePositiveAmount(amount, currency, label) {
  const n = roundCurrencyAmount(amount, currency);

  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${label} doit être positif`);
  }

  return n;
}

function safeLogInfo(message) {
  try {
    if (logger && typeof logger.info === "function") {
      logger.info(message);
      return;
    }

    console.log(message);
  } catch {}
}

module.exports = (conn = mongoose) => {
  if (conn.models.TxWalletBalance) return conn.models.TxWalletBalance;

  const Schema = mongoose.Schema;

  const balanceSchema = new Schema(
    {
      user: {
        type: Schema.Types.ObjectId,
        ref: "User",
        required: [true, "L'identifiant utilisateur est requis"],
        index: true,
      },

      currency: {
        type: String,
        required: true,
        default: "CAD",
        uppercase: true,
        trim: true,
        maxlength: 4,
        index: true,
      },

      amount: {
        type: mongoose.Schema.Types.Decimal128,
        required: true,
        default: () => mongoose.Types.Decimal128.fromString("0"),
      },

      reservedAmount: {
        type: mongoose.Schema.Types.Decimal128,
        required: true,
        default: () => mongoose.Types.Decimal128.fromString("0"),
      },

      availableAmount: {
        type: mongoose.Schema.Types.Decimal128,
        required: true,
        default: () => mongoose.Types.Decimal128.fromString("0"),
      },

      status: {
        type: String,
        enum: ["active", "locked"],
        default: "active",
        index: true,
      },

      /**
       * Mode du propriétaire, posé à la création, jamais réécrit. Remplace
       * l'ancien `isSandbox`, que rien n'empêchait de modifier.
       */
      mode: {
        type: String,
        enum: MODE_VALUES,
        required: true,
        immutable: true,
      },

      metadata: {
        type: mongoose.Schema.Types.Mixed,
        default: null,
      },
    },
    {
      timestamps: true,
      versionKey: "__v",
      optimisticConcurrency: true,
      collection: "tx_wallet_balances",
    }
  );

  balanceSchema.index({ user: 1, currency: 1 }, { unique: true });
  balanceSchema.index({ user: 1, currency: 1, status: 1 });

  balanceSchema.pre("validate", function () {
    this.currency = normCurrency(this.currency);

    const amount = normalizeNumber(this.amount?.toString?.() || 0);
    const reserved = normalizeNumber(this.reservedAmount?.toString?.() || 0);

    const safeAmount = Math.max(0, roundCurrencyAmount(amount, this.currency));
    const safeReserved = Math.max(
      0,
      roundCurrencyAmount(reserved, this.currency)
    );
    const safeReservedFinal = Math.min(safeReserved, safeAmount);
    const available = Math.max(0, safeAmount - safeReservedFinal);

    this.amount = toFixedAmount(safeAmount, this.currency);
    this.reservedAmount = toFixedAmount(safeReservedFinal, this.currency);
    this.availableAmount = toFixedAmount(available, this.currency);
  });

  balanceSchema.statics.findWallet = async function (
    userId,
    currency,
    opts = {}
  ) {
    const cur = normCurrency(currency);

    /**
     * Lecture : le mode est facultatif. Fourni, il restreint ; absent, on lit
     * le portefeuille tel qu'il est (son propre `mode` dit lequel c'est).
     */
    const { mode, ...queryOpts } = opts || {};
    const filter = { user: userId, currency: cur };
    if (mode !== undefined) {
      Object.assign(filter, splitModeOpts({ mode }, "findWallet").modeMatch);
    }

    return this.findOne(filter, null, queryOpts);
  };

  balanceSchema.statics.ensureWallet = async function (
    userId,
    currency,
    opts = {}
  ) {
    const cur = normCurrency(currency);
    const { mode, modeMatch, queryOpts } = splitModeOpts(opts, "ensureWallet");

    const existing = await this.findOne(
      { user: userId, currency: cur },
      null,
      queryOpts
    );

    if (existing) {
      if (walletModeOf(existing) !== mode) {
        throw modeMismatchError(userId, cur, mode, walletModeOf(existing));
      }
      return existing;
    }

    try {
      return await this.findOneAndUpdate(
        { user: userId, currency: cur, ...modeMatch },
        {
          $setOnInsert: {
            user: userId,
            currency: cur,
            mode,
            amount: toFixedAmount(0, cur),
            reservedAmount: toFixedAmount(0, cur),
            availableAmount: toFixedAmount(0, cur),
            status: "active",
          },
        },
        {
          returnDocument: "after",
          upsert: true,
          setDefaultsOnInsert: true,
          ...queryOpts,
        }
      );
    } catch (err) {
      // Course entre deux créations : l'index unique {user, currency} a
      // refusé la seconde. On relit et on rend une erreur qui dit la vérité.
      if (err?.code !== 11000) throw err;

      const raced = await this.findOne({ user: userId, currency: cur }, null, queryOpts);
      if (raced && walletModeOf(raced) === mode) return raced;
      throw modeMismatchError(userId, cur, mode, walletModeOf(raced));
    }
  };

  balanceSchema.statics.credit = async function (
    userId,
    currency,
    amount,
    opts = {}
  ) {
    const cur = normCurrency(currency);
    const n = ensurePositiveAmount(amount, cur, "Le montant à créditer");

    const { modeMatch, queryOpts } = splitModeOpts(opts, "mouvement");
    await this.ensureWallet(userId, cur, opts);

    const doc = await this.findOneAndUpdate(
      {
        user: userId,
        currency: cur,
        ...modeMatch,
        status: "active",
      },
      {
        $inc: {
          amount: n,
          availableAmount: n,
        },
      },
      {
        returnDocument: "after",
        ...queryOpts,
      }
    );

    if (!doc) {
      throw new Error(`Wallet actif introuvable pour ${cur}`);
    }

    safeLogInfo(
      `[TxWalletBalance.credit] user=${userId} currency=${cur} amount=${n}`
    );

    return doc;
  };

  balanceSchema.statics.debit = async function (
    userId,
    currency,
    amount,
    opts = {}
  ) {
    const cur = normCurrency(currency);
    const n = ensurePositiveAmount(amount, cur, "Le montant à débiter");

    const { modeMatch, queryOpts } = splitModeOpts(opts, "mouvement");
    await this.ensureWallet(userId, cur, opts);

    const doc = await this.findOneAndUpdate(
      {
        user: userId,
        currency: cur,
        ...modeMatch,
        status: "active",
        availableAmount: { $gte: n },
        amount: { $gte: n },
      },
      {
        $inc: {
          amount: -n,
          availableAmount: -n,
        },
      },
      {
        returnDocument: "after",
        ...queryOpts,
      }
    );

    if (!doc) {
      throw insufficientFunds(`Solde insuffisant pour ${cur}`);
    }

    safeLogInfo(
      `[TxWalletBalance.debit] user=${userId} currency=${cur} amount=${n}`
    );

    return doc;
  };

  balanceSchema.statics.reserve = async function (
    userId,
    currency,
    amount,
    opts = {}
  ) {
    const cur = normCurrency(currency);
    const n = ensurePositiveAmount(amount, cur, "Le montant à réserver");

    const { modeMatch, queryOpts } = splitModeOpts(opts, "mouvement");
    await this.ensureWallet(userId, cur, opts);

    const doc = await this.findOneAndUpdate(
      {
        user: userId,
        currency: cur,
        ...modeMatch,
        status: "active",
        availableAmount: { $gte: n },
      },
      {
        $inc: {
          reservedAmount: n,
          availableAmount: -n,
        },
      },
      {
        returnDocument: "after",
        ...queryOpts,
      }
    );

    if (!doc) {
      throw insufficientFunds(`Fonds disponibles insuffisants pour réserve ${cur}`);
    }

    safeLogInfo(
      `[TxWalletBalance.reserve] user=${userId} currency=${cur} amount=${n}`
    );

    return doc;
  };

  balanceSchema.statics.releaseReserve = async function (
    userId,
    currency,
    amount,
    opts = {}
  ) {
    const cur = normCurrency(currency);
    const n = ensurePositiveAmount(amount, cur, "Le montant à libérer");
    const { modeMatch, queryOpts } = splitModeOpts(opts, "releaseReserve");

    const doc = await this.findOneAndUpdate(
      {
        user: userId,
        currency: cur,
        ...modeMatch,
        status: "active",
        reservedAmount: { $gte: n },
      },
      {
        $inc: {
          reservedAmount: -n,
          availableAmount: n,
        },
      },
      {
        returnDocument: "after",
        ...queryOpts,
      }
    );

    if (!doc) {
      throw new Error(`Réserve insuffisante pour ${cur}`);
    }

    safeLogInfo(
      `[TxWalletBalance.releaseReserve] user=${userId} currency=${cur} amount=${n}`
    );

    return doc;
  };

  balanceSchema.statics.releaseReserveForAutoCancel = async function (
    userId,
    currency,
    amount,
    opts = {}
  ) {
    const doc = await this.releaseReserve(userId, currency, amount, opts);

    safeLogInfo(
      `[TxWalletBalance.releaseReserveForAutoCancel] user=${userId} currency=${normCurrency(
        currency
      )} amount=${roundCurrencyAmount(amount, currency)}`
    );

    return doc;
  };

  balanceSchema.statics.captureReserve = async function (
    userId,
    currency,
    amount,
    opts = {}
  ) {
    const cur = normCurrency(currency);
    const n = ensurePositiveAmount(amount, cur, "Le montant à capturer");
    const { modeMatch, queryOpts } = splitModeOpts(opts, "captureReserve");

    const doc = await this.findOneAndUpdate(
      {
        user: userId,
        currency: cur,
        ...modeMatch,
        status: "active",
        reservedAmount: { $gte: n },
        amount: { $gte: n },
      },
      {
        $inc: {
          reservedAmount: -n,
          amount: -n,
        },
      },
      {
        returnDocument: "after",
        ...queryOpts,
      }
    );

    if (!doc) {
      throw new Error(`Réserve insuffisante pour capture ${cur}`);
    }

    safeLogInfo(
      `[TxWalletBalance.captureReserve] user=${userId} currency=${cur} amount=${n}`
    );

    return doc;
  };

  balanceSchema.statics.cancelReservedWithFee = async function (
    userId,
    currency,
    payload = {},
    opts = {}
  ) {
    const cur = normCurrency(currency);

    const refundAmount = roundCurrencyAmount(payload.refundAmount || 0, cur);
    const feeAmount = roundCurrencyAmount(payload.feeAmount || 0, cur);
    const totalReservedAmount = roundCurrencyAmount(
      payload.totalReservedAmount || refundAmount + feeAmount,
      cur
    );

    if (!Number.isFinite(refundAmount) || refundAmount < 0) {
      throw new Error("Le montant à rembourser est invalide");
    }

    if (!Number.isFinite(feeAmount) || feeAmount < 0) {
      throw new Error("Les frais d’annulation sont invalides");
    }

    if (!Number.isFinite(totalReservedAmount) || totalReservedAmount <= 0) {
      throw new Error("Le montant réservé total est invalide");
    }

    /**
     * ⚠️ CORRECTIF. Cette garde testait `>`, donc elle tolérait
     * `refund + fee < totalReserved` — et ce cas CASSE l'invariant du
     * portefeuille.
     *
     * Le calcul : avant, `amount = A`, `reserved = R`, `available = A - R`.
     * L'opération fait `reserved -= total`, `available += refund`,
     * `amount -= fee`. Pour que `amount = available + reserved` tienne encore,
     * il faut `total = refund + fee`. Sinon la différence disparaît de la
     * réserve sans jamais réapparaître ailleurs : le portefeuille détient un
     * montant qui n'est ni disponible ni réservé.
     *
     * Le défaut était sournois — un `.save()` ultérieur sur le document
     * recalcule `available = amount - reserved` dans le hook `pre("validate")`
     * et **rend l'écart au solde disponible**. Selon qu'un save intervienne ou
     * non, le même retrait produisait donc deux soldes différents. Un écart de
     * réconciliation impossible à expliquer après coup.
     *
     * L'égalité est désormais exigée, avec une tolérance d'un centième pour
     * absorber l'arrondi des devises à décimales.
     */
    const reconciliationGap = Math.abs(
      refundAmount + feeAmount - totalReservedAmount
    );

    if (reconciliationGap > 0.005) {
      throw new Error(
        `Décomposition invalide : remboursement (${refundAmount}) + frais (${feeAmount}) ` +
          `doivent égaler le montant réservé (${totalReservedAmount})`
      );
    }

    const update = {
      $inc: {
        reservedAmount: -totalReservedAmount,
      },
    };

    if (refundAmount > 0) {
      update.$inc.availableAmount = refundAmount;
    }

    if (feeAmount > 0) {
      update.$inc.amount = -feeAmount;
    }

    const { modeMatch, queryOpts } = splitModeOpts(opts, "cancelReservedWithFee");

    const doc = await this.findOneAndUpdate(
      {
        user: userId,
        currency: cur,
        ...modeMatch,
        status: "active",
        reservedAmount: { $gte: totalReservedAmount },
        amount: { $gte: feeAmount },
      },
      update,
      {
        returnDocument: "after",
        ...queryOpts,
      }
    );

    if (!doc) {
      throw new Error(
        `Réserve insuffisante pour annulation/remboursement en ${cur}`
      );
    }

    safeLogInfo(
      `[TxWalletBalance.cancelReservedWithFee] user=${userId} currency=${cur} refund=${refundAmount} fee=${feeAmount} totalReserved=${totalReservedAmount}`
    );

    return doc;
  };

  balanceSchema.methods.toSafeJSON = function () {
    return {
      id: this._id,
      user: this.user,
      currency: this.currency,
      amount: Number(this.amount?.toString?.() || 0),
      reservedAmount: Number(this.reservedAmount?.toString?.() || 0),
      availableAmount: Number(this.availableAmount?.toString?.() || 0),
      status: this.status,
      mode: walletModeOf(this),
      metadata: this.metadata,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  };

  balanceSchema.set("toJSON", {
    transform(_doc, ret) {
      ret.id = ret._id;
      ret.amount = Number(ret.amount?.toString?.() || 0);
      ret.reservedAmount = Number(ret.reservedAmount?.toString?.() || 0);
      ret.availableAmount = Number(ret.availableAmount?.toString?.() || 0);
      delete ret._id;
      return ret;
    },
  });

  return conn.model("TxWalletBalance", balanceSchema);
};