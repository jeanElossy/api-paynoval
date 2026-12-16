"use strict";

/**
 * ============================================================================
 * CLIENT SUMSUB DE TX-CORE (2026-12-15)
 * ============================================================================
 *
 * Requêtes SIGNÉES (docs.sumsub.com « Authentication ») : en-têtes
 * `X-App-Token`, `X-App-Access-Ts` (secondes) et `X-App-Access-Sig` =
 * HMAC-SHA256 hexadécimal de `ts + MÉTHODE + chemin?requête + corps brut`.
 *
 * Sécurité :
 *   - hôte FIXE `https://api.sumsub.com` : le secret ne part jamais ailleurs
 *     (une variable d'environnement modifiée ne détourne pas la signature) ;
 *   - les octets envoyés sont exactement ceux qui ont été signés ;
 *   - aucune redirection suivie, délai borné ;
 *   - aucune réponse brute journalisée (elle porte des données d'identité).
 *
 * Usage : vérification d'identité du DESTINATAIRE d'un transfert
 * (`services/transferClaims/recipientIdentity.js`).
 */

const crypto = require("crypto");
const axios = require("axios");

const BASE_URL = "https://api.sumsub.com";

function str(v) {
  return String(v ?? "").trim();
}

function credentials(env = process.env) {
  const appToken = str(env.SUMSUB_APP_TOKEN);
  const secretKey = str(env.SUMSUB_SECRET_KEY);
  return appToken && secretKey ? { appToken, secretKey } : null;
}

/** Signature d'une requête. PUR. */
function signRequest({ secretKey, ts, method, pathWithQuery, bodyString = "" }) {
  return crypto
    .createHmac("sha256", secretKey)
    .update(`${ts}${String(method).toUpperCase()}${pathWithQuery}${bodyString}`)
    .digest("hex");
}

function sumsubError(code, status, extra = {}) {
  const err = new Error(code);
  err.code = code;
  err.status = status;
  Object.assign(err, extra);
  return err;
}

async function request({ method = "GET", pathWithQuery, body = null, env = process.env, http = axios, now = Date.now }) {
  const creds = credentials(env);
  if (!creds) throw sumsubError("SUMSUB_CREDENTIALS_MISSING", 503);

  const bodyString = body ? JSON.stringify(body) : "";
  const ts = String(Math.floor(now() / 1000));
  const signature = signRequest({ secretKey: creds.secretKey, ts, method, pathWithQuery, bodyString });

  try {
    const response = await http.request({
      method,
      url: `${BASE_URL}${pathWithQuery}`,
      data: bodyString || undefined,
      timeout: Math.min(Math.max(Number(env.SUMSUB_TIMEOUT_MS) || 15000, 2000), 30000),
      maxRedirects: 0,
      transformRequest: [(data) => data],
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-App-Token": creds.appToken,
        "X-App-Access-Ts": ts,
        "X-App-Access-Sig": signature,
      },
    });
    return response.data || {};
  } catch (err) {
    // Statut et code d'erreur Sumsub seulement — jamais le corps.
    throw sumsubError("SUMSUB_REQUEST_FAILED", err?.response?.status >= 500 || !err?.response ? 503 : 502, {
      providerStatus: err?.response?.status || null,
      providerCode: err?.response?.data?.errorCode || null,
    });
  }
}

/** Crée un demandeur (une personne à vérifier) pour un niveau donné. */
function createApplicant({ externalUserId, levelName, fixedInfo, env, http }) {
  return request({
    method: "POST",
    pathWithQuery: `/resources/applicants?levelName=${encodeURIComponent(levelName)}`,
    body: { externalUserId, type: "individual", ...(fixedInfo ? { fixedInfo } : {}) },
    env,
    http,
  });
}

/** Jeton du SDK web, pour UN demandeur, durée courte. */
function createSdkAccessToken({ userId, levelName, ttlInSecs = 600, env, http }) {
  return request({ method: "POST", pathWithQuery: "/resources/accessTokens/sdk", body: { userId, levelName, ttlInSecs }, env, http });
}

/** État de revue relu (fait foi). */
function getApplicantStatus({ applicantId, env, http }) {
  return request({ pathWithQuery: `/resources/applicants/${encodeURIComponent(applicantId)}/status`, env, http });
}

/** Données du demandeur (nom LU sur la pièce : `info`). */
function getApplicantData({ applicantId, env, http }) {
  return request({ pathWithQuery: `/resources/applicants/${encodeURIComponent(applicantId)}/one`, env, http });
}

module.exports = {
  BASE_URL,
  credentials,
  signRequest,
  request,
  createApplicant,
  createSdkAccessToken,
  getApplicantStatus,
  getApplicantData,
};
