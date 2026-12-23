// "use strict";

// const asyncHandler = require("express-async-handler");
// const mongoose = require("mongoose");
// const { getTxConn } = require("../config/db");
// const buildTxWalletBalanceModel = require("../models/TxWalletBalance");
// const buildCagnotteVaultWithdrawalSettlementModel = require("../models/CagnotteVaultWithdrawalSettlement");

// function normalizeCurrencyCode(raw) {
//   const s = String(raw || "").trim().toUpperCase();
//   if (!s) return "";
//   const cleaned = s.replace(/[^A-Z]/g, "");
//   if (cleaned === "US" || cleaned === "USDOLLAR") return "USD";
//   if (cleaned === "CAD" || cleaned.endsWith("CAD")) return "CAD";
//   if (cleaned === "EUR") return "EUR";
//   if (cleaned === "XOF" || cleaned.includes("CFA")) return "XOF";
//   if (cleaned === "XAF") return "XAF";
//   if (cleaned.length >= 3) return cleaned.slice(0, 3);
//   return cleaned;
// }

// function round2(n) {
//   return Math.round(Number(n || 0) * 100) / 100;
// }

// function toUserClauses(userId) {
//   const id = String(userId || "").trim();
//   if (!id) return [];

//   const clauses = [
//     { userId: id },
//     { user: id },
//     { ownerId: id },
//     { owner: id },
//   ];

//   if (mongoose.Types.ObjectId.isValid(id)) {
//     const oid = new mongoose.Types.ObjectId(id);
//     clauses.push(
//       { userId: oid },
//       { user: oid },
//       { ownerId: oid },
//       { owner: oid }
//     );
//   }

//   return clauses;
// }

// async function findWalletForUser({ TxWalletBalance, userId, currency, session }) {
//   const cur = normalizeCurrencyCode(currency);
//   return TxWalletBalance.findOne({
//     currency: cur,
//     $or: toUserClauses(userId),
//   }).session(session);
// }

// async function ensureWalletForUser({ TxWalletBalance, userId, currency, session }) {
//   let wallet = await findWalletForUser({
//     TxWalletBalance,
//     userId,
//     currency,
//     session,
//   });

//   if (wallet) return wallet;

//   const docs = await TxWalletBalance.create(
//     [
//       {
//         userId: String(userId),
//         currency: normalizeCurrencyCode(currency),
//         amount: 0,
//         availableAmount: 0,
//         reservedAmount: 0,
//         status: "ACTIVE",
//         isActive: true,
//       },
//     ],
//     { session }
//   );

//   return docs[0];
// }


// exports.settleCagnotteVaultWithdrawal = asyncHandler(async (req, res) => {
//   const txConn = getTxConn();
//   const TxWalletBalance = buildTxWalletBalanceModel(txConn);
//   const CagnotteVaultWithdrawalSettlement =
//     buildCagnotteVaultWithdrawalSettlementModel(txConn);

//   const {
//     reference,
//     idempotencyKey,
//     userId,
//     adminUserId,
//     vaultId,
//     cagnotteId,
//     cagnotteName,
//     mode,
//     credit,
//     feeDebit,
//     meta,
//   } = req.body || {};

//   const ref = String(reference || "").trim();
//   const idem = String(idempotencyKey || "").trim();
//   const beneficiaryUserId = String(userId || "").trim();
//   const adminId = String(adminUserId || "").trim();
//   const vId = String(vaultId || "").trim();
//   const cId = String(cagnotteId || "").trim();
//   const m = String(mode || "").trim().toLowerCase();

//   const creditAmount = round2(credit?.amount);
//   const creditCurrency = normalizeCurrencyCode(credit?.currency);

//   const feeAmount = round2(feeDebit?.amount || 0);
//   const feeCurrency = normalizeCurrencyCode(feeDebit?.currency);

//   if (!ref || !idem || !beneficiaryUserId || !vId || !cId) {
//     return res.status(400).json({
//       success: false,
//       error:
//         "reference, idempotencyKey, userId, vaultId et cagnotteId sont requis.",
//     });
//   }

//   if (!["full", "partial"].includes(m)) {
//     return res.status(400).json({
//       success: false,
//       error: "mode invalide. Valeurs autorisées: full, partial.",
//     });
//   }

//   if (!creditCurrency || creditAmount <= 0) {
//     return res.status(400).json({
//       success: false,
//       error: "credit.amount/credit.currency invalides.",
//     });
//   }

//   if (feeAmount > 0 && !feeCurrency) {
//     return res.status(400).json({
//       success: false,
//       error: "feeDebit.currency est requis si feeDebit.amount > 0.",
//     });
//   }

//   if (feeAmount > creditAmount) {
//     return res.status(400).json({
//       success: false,
//       error: "feeDebit.amount ne peut pas dépasser credit.amount.",
//     });
//   }

//   const existingByReference =
//     await CagnotteVaultWithdrawalSettlement.findOne({ reference: ref }).lean();

//   if (existingByReference) {
//     return res.status(200).json({
//       success: true,
//       alreadyProcessed: true,
//       transactionId: String(existingByReference._id),
//       reference: existingByReference.reference,
//       newBalance:
//         existingByReference?.userWalletAfter?.availableAmount ??
//         existingByReference?.userWalletAfter?.amount ??
//         null,
//       data: existingByReference,
//     });
//   }

//   const existingByIdem =
//     await CagnotteVaultWithdrawalSettlement.findOne({
//       userId: beneficiaryUserId,
//       idempotencyKey: idem,
//     }).lean();

//   if (existingByIdem) {
//     return res.status(200).json({
//       success: true,
//       alreadyProcessed: true,
//       transactionId: String(existingByIdem._id),
//       reference: existingByIdem.reference,
//       newBalance:
//         existingByIdem?.userWalletAfter?.availableAmount ??
//         existingByIdem?.userWalletAfter?.amount ??
//         null,
//       data: existingByIdem,
//     });
//   }

//   const session = await txConn.startSession();
//   let committed = false;

//   try {
//     session.startTransaction();

//     // 1) Créditer wallet utilisateur
//     const userWallet = await ensureWalletForUser({
//       TxWalletBalance,
//       userId: beneficiaryUserId,
//       currency: creditCurrency,
//       session,
//     });

//     const updatedUserWallet = await TxWalletBalance.findOneAndUpdate(
//       { _id: userWallet._id },
//       {
//         $inc: {
//           amount: creditAmount,
//           availableAmount: creditAmount,
//         },
//       },
//       { new: true, session }
//     );

//     if (!updatedUserWallet) {
//       await session.abortTransaction();
//       return res.status(409).json({
//         success: false,
//         error: "Impossible de créditer le wallet utilisateur.",
//       });
//     }

//     // 2) Créditer admin pour les frais si fournis
//     let updatedAdminWallet = null;

//     if (feeAmount > 0) {
//       if (!adminId) {
//         await session.abortTransaction();
//         return res.status(400).json({
//           success: false,
//           error: "adminUserId est requis si feeDebit.amount > 0.",
//         });
//       }

//       const adminWallet = await ensureWalletForUser({
//         TxWalletBalance,
//         userId: adminId,
//         currency: feeCurrency,
//         session,
//       });

//       updatedAdminWallet = await TxWalletBalance.findOneAndUpdate(
//         { _id: adminWallet._id },
//         {
//           $inc: {
//             amount: feeAmount,
//             availableAmount: feeAmount,
//           },
//         },
//         { new: true, session }
//       );
//     }

//     // 3) Historiser règlement
//     const settlementDocs = await CagnotteVaultWithdrawalSettlement.create(
//       [
//         {
//           reference: ref,
//           idempotencyKey: idem,
//           userId: beneficiaryUserId,
//           adminUserId: adminId || undefined,
//           vaultId: vId,
//           cagnotteId: cId,
//           cagnotteName: String(cagnotteName || "").trim(),
//           mode: m,
//           credit: {
//             amount: creditAmount,
//             currency: creditCurrency,
//           },
//           feeDebit: {
//             amount: feeAmount,
//             currency: feeCurrency || undefined,
//             baseAmount: round2(feeDebit?.baseAmount || 0),
//             baseCurrencyCode: normalizeCurrencyCode(feeDebit?.baseCurrencyCode),
//           },
//           status: "confirmed",
//           userWalletAfter: {
//             walletId: String(updatedUserWallet._id),
//             currency: updatedUserWallet.currency,
//             amount: round2(updatedUserWallet.amount),
//             availableAmount: round2(updatedUserWallet.availableAmount),
//             reservedAmount: round2(updatedUserWallet.reservedAmount || 0),
//           },
//           adminWalletAfter: updatedAdminWallet
//             ? {
//                 walletId: String(updatedAdminWallet._id),
//                 currency: updatedAdminWallet.currency,
//                 amount: round2(updatedAdminWallet.amount),
//                 availableAmount: round2(updatedAdminWallet.availableAmount),
//                 reservedAmount: round2(updatedAdminWallet.reservedAmount || 0),
//               }
//             : null,
//           meta: meta || {},
//         },
//       ],
//       { session }
//     );

//     const settlement = settlementDocs[0];

//     await session.commitTransaction();
//     committed = true;

//     return res.status(201).json({
//       success: true,
//       transactionId: String(settlement._id),
//       reference: settlement.reference,
//       newBalance:
//         settlement?.userWalletAfter?.availableAmount ??
//         settlement?.userWalletAfter?.amount ??
//         null,
//       data: settlement.toObject ? settlement.toObject() : settlement,
//     });
//   } catch (err) {
//     try {
//       if (!committed) await session.abortTransaction();
//     } catch (_) {}

//     return res.status(500).json({
//       success: false,
//       error: err?.message || "Erreur interne TX Core.",
//     });
//   } finally {
//     try {
//       session.endSession();
//     } catch (_) {}
//   }
// });






"use strict";

const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const { getTxConn } = require("../config/db");
const buildTxWalletBalanceModel = require("../models/TxWalletBalance");
const buildCagnotteVaultWithdrawalSettlementModel = require("../models/CagnotteVaultWithdrawalSettlement");
const { runWithTransaction } = require("../utils/transactionRunner");
const { canUseSharedSession } = require("../utils/sharedSession");
const { getUsersConn } = require("../config/db");
const {
  settlementObjectIdFromReference,
  postCagnotteVaultWithdrawalEntries,
} = require("../services/ledgerService");
const buildCagnotteVaultPositionModel = require("../models/CagnotteVaultPosition");
const { debitPosition, positionToJSON } = require("../services/cagnotte/vaultPosition");
const { assertSupportedCagnotteCurrency } = require("../services/cagnotte/currencies");
const { modeMatchFilter } = require("../utils/accountMode");
const {
  loadCagnotteScope,
  assertUserInCagnotteScope,
} = require("../services/cagnotte/cagnotteScope");
const logger = require("../utils/logger");

function normalizeCurrencyCode(raw) {
  const s = String(raw || "").trim().toUpperCase();
  if (!s) return "";
  const cleaned = s.replace(/[^A-Z]/g, "");
  if (cleaned === "US" || cleaned === "USDOLLAR") return "USD";
  if (cleaned === "CAD" || cleaned.endsWith("CAD")) return "CAD";
  if (cleaned === "EUR") return "EUR";
  if (cleaned === "XOF" || cleaned.includes("CFA")) return "XOF";
  if (cleaned === "XAF") return "XAF";
  if (cleaned.length >= 3) return cleaned.slice(0, 3);
  return cleaned;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function toUserClauses(userId) {
  const id = String(userId || "").trim();
  if (!id) return [];

  const clauses = [
    { userId: id },
    { user: id },
    { ownerId: id },
    { owner: id },
  ];

  if (mongoose.Types.ObjectId.isValid(id)) {
    const oid = new mongoose.Types.ObjectId(id);
    clauses.push(
      { userId: oid },
      { user: oid },
      { ownerId: oid },
      { owner: oid }
    );
  }

  return clauses;
}

async function findWalletForUser({ TxWalletBalance, userId, currency, accountMode, session }) {
  const cur = normalizeCurrencyCode(currency);
  return TxWalletBalance.findOne({
    currency: cur,
    ...modeMatchFilter(accountMode),
    $or: toUserClauses(userId),
  }).session(session);
}

async function ensureWalletForUser({ TxWalletBalance, userId, currency, accountMode, session }) {
  let wallet = await findWalletForUser({
    TxWalletBalance,
    userId,
    currency,
    accountMode,
    session,
  });

  if (wallet) return wallet;

  const docs = await TxWalletBalance.create(
    [
      {
        mode: accountMode,
        userId: String(userId),
        currency: normalizeCurrencyCode(currency),
        amount: 0,
        availableAmount: 0,
        reservedAmount: 0,
        status: "ACTIVE",
        isActive: true,
      },
    ],
    { session }
  );

  return docs[0];
}

exports.settleCagnotteVaultWithdrawal = asyncHandler(async (req, res) => {
  const txConn = getTxConn();
  const TxWalletBalance = buildTxWalletBalanceModel(txConn);
  const CagnotteVaultWithdrawalSettlement =
    buildCagnotteVaultWithdrawalSettlementModel(txConn);

  const {
    reference,
    idempotencyKey,
    userId,
    vaultId,
    cagnotteId,
    cagnotteName,
    mode,
    credit,
    meta,
  } = req.body || {};

  const ref = String(reference || "").trim();
  const idem = String(idempotencyKey || "").trim();
  const beneficiaryUserId = String(userId || "").trim();
  const vId = String(vaultId || "").trim();
  const cId = String(cagnotteId || "").trim();
  const m = String(mode || "").trim().toLowerCase();

  const creditAmount = round2(credit?.amount);

  /**
   * ⚠️ Devise STRICTE, plus `normalizeCurrencyCode` : celui-ci tronquait tout
   * code inconnu à trois lettres (« USDT » → « USD »). Sur un retrait, une
   * devise approximative crédite le mauvais portefeuille.
   */
  let creditCurrency = "";
  try {
    creditCurrency = assertSupportedCagnotteCurrency(credit?.currency, process.env, "devise du retrait");
  } catch (err) {
    return res.status(err.status || 422).json({ success: false, code: err.code, error: err.message });
  }

  if (!ref || !idem || !beneficiaryUserId || !vId || !cId) {
    return res.status(400).json({
      success: false,
      error:
        "reference, idempotencyKey, userId, vaultId et cagnotteId sont requis.",
    });
  }

  if (!["full", "partial"].includes(m)) {
    return res.status(400).json({
      success: false,
      error: "mode invalide. Valeurs autorisées: full, partial.",
    });
  }

  if (!creditCurrency || creditAmount <= 0) {
    return res.status(400).json({
      success: false,
      error: "credit.amount/credit.currency invalides.",
    });
  }

  /**
   * ⚠️ REFUS EN FERMETURE QUAND AUCUNE TRANSACTION N'EST DISPONIBLE — voir la
   * justification détaillée dans `cagnotteSettlementController.js`. Sans session
   * partagée, l'écriture au grand livre sortirait de la transaction qui porte le
   * crédit du portefeuille.
   */
  if (!canUseSharedSession(getUsersConn, getTxConn)) {
    logger.error(
      "[cagnotte][vault-withdrawal] REFUS : session atomique indisponible",
      {
        reference: ref,
        consequence:
          "le grand livre s'écrirait hors transaction ; aucun mouvement n'a eu lieu",
      }
    );

    return res.status(503).json({
      success: false,
      code: "ATOMIC_SESSION_UNAVAILABLE",
      error:
        "Retrait de coffre refusé : les deux bases ne partagent pas de session " +
        "Mongo, le crédit du portefeuille et l'écriture au grand livre ne " +
        "peuvent donc pas être atomiques. Vérifier MONGO_SHARE_CLIENT.",
    });
  }

  /**
   * Mode de la cagnotte, relu en base ; le bénéficiaire (son propriétaire) est
   * du même monde. Un coffre de simulation ne crédite qu'un portefeuille de
   * simulation, et réciproquement.
   */
  let accountMode;
  if (!mongoose.Types.ObjectId.isValid(beneficiaryUserId)) {
    return res.status(400).json({ success: false, code: "INVALID_USER_ID", error: "Identifiant du bénéficiaire invalide." });
  }
  try {
    const scope = await loadCagnotteScope(cId);
    const beneficiary = await getUsersConn()
      .db.collection("users")
      .findOne(
        { _id: new mongoose.Types.ObjectId(beneficiaryUserId) },
        { projection: { mode: 1, isSandbox: 1, isReviewerAccount: 1, sandboxGroupId: 1 } }
      );
    if (!beneficiary) {
      return res.status(404).json({ success: false, code: "USER_NOT_FOUND", error: "Bénéficiaire introuvable." });
    }
    accountMode = assertUserInCagnotteScope(beneficiary, scope);
  } catch (err) {
    return res
      .status(err.status || 500)
      .json({ success: false, code: err.code || "SCOPE_UNAVAILABLE", error: err.message });
  }

  const settlementId = settlementObjectIdFromReference(
    ref,
    "cagnotte.vaultWithdrawal"
  );

  const existingByReference =
    await CagnotteVaultWithdrawalSettlement.findOne({ reference: ref }).lean();

  if (existingByReference) {
    return res.status(200).json({
      success: true,
      alreadyProcessed: true,
      transactionId: String(existingByReference._id),
      reference: existingByReference.reference,
      newBalance:
        existingByReference?.userWalletAfter?.availableAmount ??
        existingByReference?.userWalletAfter?.amount ??
        null,
      data: existingByReference,
    });
  }

  const existingByIdem =
    await CagnotteVaultWithdrawalSettlement.findOne({
      userId: beneficiaryUserId,
      idempotencyKey: idem,
    }).lean();

  if (existingByIdem) {
    return res.status(200).json({
      success: true,
      alreadyProcessed: true,
      transactionId: String(existingByIdem._id),
      reference: existingByIdem.reference,
      newBalance:
        existingByIdem?.userWalletAfter?.availableAmount ??
        existingByIdem?.userWalletAfter?.amount ??
        null,
      data: existingByIdem,
    });
  }

  const session = await txConn.startSession();
  let positionAfter = null;

  try {
    /**
     * Unité de travail rejouable.
     *
     * Rejouabilité vérifiée : crédit du portefeuille et création du règlement,
     * toutes deux sur la base Transactions, aucun appel réseau. Un rejeu repart
     * d'un état annulé — le `$inc` n'est donc pas cumulé.
     *
     * Le refus métier ne répond plus depuis l'intérieur : il LÈVE. La réponse
     * HTTP s'écrit dehors, une seule fois, quel que soit le nombre de rejeux.
     */
    const settlement = await runWithTransaction(session, async () => {
      /**
       * ⚠️ LE PLAFOND QUI MANQUAIT (R-14 / R-15, 2026-09-10).
       *
       * Ce contrôleur créditait le montant ANNONCÉ par le backend, sans aucune
       * limite. Or le coffre backend pouvait être gonflé (taux fourni par le
       * client) ou re-libellé (devise de cagnotte modifiable). Le retrait est
       * désormais un débit CONDITIONNEL de la position Tx-Core : devise
       * identique, cagnotte close, solde suffisant — sinon rien ne bouge.
       */
      positionAfter = await debitPosition({
        Model: buildCagnotteVaultPositionModel(txConn),
        vaultId: vId,
        currency: creditCurrency,
        amount: creditAmount,
        kind: "WITHDRAWAL",
        requireClosed: true,
        session,
      });

      const userWallet = await ensureWalletForUser({
        TxWalletBalance,
        userId: beneficiaryUserId,
        currency: creditCurrency,
        accountMode,
        session,
      });

      const updatedUserWallet = await TxWalletBalance.findOneAndUpdate(
        // Portefeuille du mode de la cagnotte : jamais d'un monde à l'autre.
        { _id: userWallet._id, ...modeMatchFilter(accountMode) },
        {
          $inc: {
            amount: creditAmount,
            availableAmount: creditAmount,
          },
        },
        { returnDocument: "after", session }
      );

      if (!updatedUserWallet) {
        const refus = new Error("Impossible de créditer le wallet utilisateur.");
        refus.statusCode = 409;
        throw refus;
      }

      const settlementDocs = await CagnotteVaultWithdrawalSettlement.create(
        [
          {
            _id: settlementId,
            accountMode,
            reference: ref,
            idempotencyKey: idem,
            userId: beneficiaryUserId,
            vaultId: vId,
            cagnotteId: cId,
            cagnotteName: String(cagnotteName || "").trim(),
            mode: m,
            credit: {
              amount: creditAmount,
              currency: creditCurrency,
            },
            feeDebit: {
              amount: 0,
              currency: undefined,
              baseAmount: 0,
              baseCurrencyCode: undefined,
            },
            status: "confirmed",
            userWalletAfter: {
              walletId: String(updatedUserWallet._id),
              currency: updatedUserWallet.currency,
              amount: round2(updatedUserWallet.amount),
              availableAmount: round2(updatedUserWallet.availableAmount),
              reservedAmount: round2(updatedUserWallet.reservedAmount || 0),
            },
            treasuryWalletAfter: null,
            meta: {
              ...(meta || {}),
              settlementKind: "cagnotte_vault_withdrawal",
              noFeeApplied: true,
              walletSeparation: {
                payerWalletModel: "TxWalletBalance",
                treasuryWalletModel: null,
              },
            },
          },
        ],
        { session }
      );

      /**
       * ⚠️ LE GRAND LIVRE, DANS LA MÊME TRANSACTION.
       *
       * Jusqu'au 2026-09-09, ce contrôleur créditait un portefeuille et écrivait
       * un règlement `confirmed` sans poser une seule `LedgerEntry` (invariants
       * 2 et 4). C'est la jambe de RETOUR de la participation : elle vide la
       * compensation cagnotte que la participation avait remplie.
       */
      await postCagnotteVaultWithdrawalEntries({
        mode: accountMode,
        settlementId: settlementDocs[0]._id,
        reference: ref,
        beneficiary: {
          userId: beneficiaryUserId,
          amount: creditAmount,
          currency: creditCurrency,
        },
        metadata: {
          settlementKind: "cagnotte_vault_withdrawal",
          cagnotteId: cId,
          vaultId: vId,
          mode: m,
        },
        session,
      });

      return settlementDocs[0];
    });

    // Réponse écrite APRÈS la transaction.
    return res.status(201).json({
      success: true,
      transactionId: String(settlement._id),
      reference: settlement.reference,
      newBalance:
        settlement?.userWalletAfter?.availableAmount ??
        settlement?.userWalletAfter?.amount ??
        null,
      data: settlement.toObject ? settlement.toObject() : settlement,
      position: positionToJSON(positionAfter),
    });
  } catch (err) {
    try {
      if (session.inTransaction?.()) await session.abortTransaction();
    } catch {}

    // Un refus métier levé dans l'unité de travail garde son code ; une
    // erreur inattendue ne renvoie pas son message interne (règle B.4).
    const status = Number(err?.statusCode || err?.status || 500);
    const named = typeof err?.code === "string";

    if (!named || status >= 500) {
      logger.error("[cagnotte][vault-withdrawal] échec", { reference: ref, message: err?.message });
    }

    return res.status(status >= 400 && status < 600 ? status : 500).json({
      success: false,
      code: named ? err.code : "INTERNAL_ERROR",
      error: named ? err.message : "Erreur interne TX Core.",
      ...(err?.details ? { details: err.details } : {}),
    });
  } finally {
    try {
      session.endSession();
    } catch {}
  }
});