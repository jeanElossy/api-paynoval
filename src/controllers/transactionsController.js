"use strict";

const logger = require("../utils/logger");
const { listInternal } = require("../services/transactions/handlers/listInternal");
const { getTransactionController } = require("../services/transactions/handlers/getTransaction");
const { initiateInternal } = require("../services/transactions/handlers/initiateInternal");
const { initiateByFlow } = require("../services/transactions/handlers/initiateByFlow");
const {
  initiateOutboundExternal,
  initiateInboundExternal,
} = require("../services/transactions/handlers/initiateExternalTransactions");
const { confirmController } = require("../services/transactions/handlers/confirmTransaction");
const { cancelController } = require("../services/transactions/handlers/cancelTransaction");
const {
  refundController,
  validateController,
  reassignController,
  archiveController,
  relaunchController,
} = require("../services/transactions/handlers/adminActions");
const {
  settleExternalTransactionWebhook,
} = require("../services/transactions/handlers/providerWebhookTransactions");

/**
 * Trace d'appel : qui, quoi, sur quelle transaction — jamais le corps, la
 * requête ni l'adresse IP (règle B.4, 2026-12-24). Un refus attendu (4xx) est
 * un avertissement ; seule une panne porte sa pile.
 */
function wrapController(name, handler) {
  return async (req, res, next) => {
    const context = {
      controller: name,
      requestId: req?.requestId || req?.id || null,
      transactionId: req?.params?.id || null,
      userId: String(req?.user?.id || req?.user?._id || "") || null,
    };

    try {
      return await handler(req, res, next);
    } catch (err) {
      const status = err?.status || err?.statusCode || err?.response?.status || 500;
      logger[status >= 500 ? "error" : "warn"]?.("[TX Controller] échec", {
        ...context,
        status,
        code: err?.code || null,
        message: err?.message,
        ...(status >= 500 ? { stack: err?.stack } : {}),
      });
      return next(err);
    }
  };
}

exports.listInternal = wrapController("listInternal", listInternal);
exports.getTransactionController = wrapController(
  "getTransactionController",
  getTransactionController
);

exports.initiateInternal = wrapController("initiateInternal", initiateInternal);
exports.initiateByFlow = wrapController("initiateByFlow", initiateByFlow);
exports.initiateOutboundExternal = wrapController(
  "initiateOutboundExternal",
  initiateOutboundExternal
);
exports.initiateInboundExternal = wrapController(
  "initiateInboundExternal",
  initiateInboundExternal
);

exports.confirmController = wrapController("confirmController", confirmController);
exports.cancelController = wrapController("cancelController", cancelController);

exports.refundController = wrapController("refundController", refundController);
exports.validateController = wrapController("validateController", validateController);
exports.reassignController = wrapController("reassignController", reassignController);
exports.archiveController = wrapController("archiveController", archiveController);
exports.relaunchController = wrapController("relaunchController", relaunchController);

exports.settleExternalTransactionWebhook = wrapController(
  "settleExternalTransactionWebhook",
  settleExternalTransactionWebhook
);