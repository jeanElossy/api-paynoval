// File: src/middleware/onlyGateway.js
'use strict';

/**
 * ✅ Version corrigée (API PayNoval):
 * - N'autorise QUE le Gateway (token gateway)
 * - Timing-safe compare
 * - Logs + IP
 */


const { timingSafeEqualStr, extractInternalToken } = require('../utils/internalTokens');
const config = require('../config');

module.exports = function onlyGateway(req, res, next) {
  const got = extractInternalToken(req);

  const expected =
    (process.env.GATEWAY_INTERNAL_TOKEN ||
      config?.internalTokens?.gateway ||
      process.env.INTERNAL_TOKEN ||
      config?.internalToken ||
      '').trim();

  if (process.env.NODE_ENV === 'production' && !expected) {
    return res.status(500).json({
      success: false,
      error: 'Token gateway interne non configuré (GATEWAY_INTERNAL_TOKEN manquant).',
    });
  }

  if (!expected || !got || !timingSafeEqualStr(String(got).trim(), expected)) {
    console.warn(
      `[PAYNOVAL] Requête interne refusée (onlyGateway) - ip=${req.ip || req.connection?.remoteAddress || 'unknown'}`
    );
    return res.status(403).json({ success: false, error: 'Accès interdit. Gateway uniquement.' });
  }

  return next();
};
