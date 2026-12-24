// src/utils/alert.js
"use strict";

/**
 * ALERTES DE L'ÉQUIPE — conformité (AML) et argent (règlement incohérent).
 *
 * ⚠️ RÉÉCRIT LE 2026-12-24 (règle B.4). L'alerte recevait le document
 * utilisateur ENTIER et le recopiait tel quel dans le journal, dans l'e-mail et
 * vers le webhook : e-mail, téléphone, données d'identité. Et le HTML de l'e-mail
 * n'était pas échappé : un nom choisi par un client pouvait y poser un lien.
 *
 * Désormais, seuls les CHAMPS NOMMÉS ci-dessous sortent. L'équipe ouvre le
 * dossier dans le back-office pour le reste — comme chez Stripe, une alerte dit
 * quoi regarder, elle ne transporte pas le dossier.
 *
 * Un seul transport e-mail : SendGrid. Une voie SMTP a existé ici sans jamais
 * être configurée : les alertes ne partaient pas (2026-09-02). Ne pas la remettre.
 */

const axios = require("axios");
const sgMail = require("@sendgrid/mail");
const logger = require("../logger");

const ALERT_FIELDS = Object.freeze([
  "type",
  "provider",
  "amount",
  "currency",
  "country",
  "field",
  "code",
  "reason",
  "flagReason",
  "count",
  "limit",
  "score",
  "transactionId",
  "reference",
  "flow",
  "consequence",
]);

const MAX_TEXT = 300;

const LABELS = Object.freeze({
  type: "Type",
  userId: "Utilisateur",
  provider: "Moyen de paiement",
  amount: "Montant",
  currency: "Devise",
  country: "Pays",
  field: "Champ concerné",
  code: "Code",
  reason: "Motif",
  flagReason: "Signal",
  count: "Nombre",
  limit: "Plafond",
  score: "Score",
  transactionId: "Transaction",
  reference: "Référence",
  flow: "Parcours",
  consequence: "Conséquence",
});

/** Ne garde que les champs nommés, en texte borné. L'utilisateur se réduit à son identifiant. */
function pickAlertFields(payload = {}) {
  const out = {};

  for (const field of ALERT_FIELDS) {
    const value = payload?.[field];
    if (value === undefined || value === null || value === "" || typeof value === "object") continue;
    out[field] = typeof value === "number" ? value : String(value).slice(0, MAX_TEXT);
  }

  const user = payload?.user;
  const userId = payload?.userId || user?._id || user?.id;
  if (userId) out.userId = String(userId);

  return out;
}

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

function renderAlertHtml(fields, title) {
  const rows = Object.entries(fields)
    .map(
      ([key, value]) =>
        `<tr><td style="padding:6px 12px 6px 0;color:#5b6770">${escapeHtml(LABELS[key] || key)}</td>` +
        `<td style="padding:6px 0"><b>${escapeHtml(value)}</b></td></tr>`
    )
    .join("");

  return (
    '<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head>' +
    '<body style="font-family:Arial,sans-serif;color:#222;margin:0;padding:24px">' +
    `<h2 style="color:#0D7E58;margin:0 0 16px">${escapeHtml(title)}</h2>` +
    `<table style="border-collapse:collapse;font-size:14px">${rows}</table>` +
    '<p style="color:#5b6770;font-size:12px;margin-top:24px">Alerte automatique PayNoval. ' +
    "Ouvrez le dossier dans le back-office pour le détail.</p></body></html>"
  );
}

function renderAlertText(fields, title) {
  return [title, "", ...Object.entries(fields).map(([key, value]) => `${LABELS[key] || key} : ${value}`)].join("\n");
}

const sender = (env = process.env) => env.ALERT_EMAIL_FROM || env.SENDGRID_FROM || env.EMAIL_FROM || "";

async function sendWebhook(fields, title) {
  const url = process.env.FRAUD_ALERT_WEBHOOK_URL;
  if (!url) return;

  try {
    await axios.post(url, { title, ...fields }, { timeout: 5000 });
  } catch (e) {
    logger.error("[ALERTE][webhook] non envoyée", { type: fields.type, message: e.message, code: e.code });
  }
}

async function sendEmail(fields, title) {
  const to = process.env.FRAUD_ALERT_EMAIL;
  if (!to) return;

  const from = sender();
  if (!process.env.SENDGRID_API_KEY || !from) {
    // La conséquence, pas seulement le manque (règle B.6).
    logger.error(
      "[ALERTE][email] SENDGRID_API_KEY ou expéditeur absent — AUCUNE alerte ne partira par " +
        "e-mail. Seul le webhook, s'il est configuré, reste."
    );
    return;
  }

  try {
    sgMail.setApiKey(process.env.SENDGRID_API_KEY);
    await sgMail.send({
      from: { email: from, name: "PayNoval Alertes" },
      to,
      subject: `[PayNoval] ${title}`,
      html: renderAlertHtml(fields, title),
      text: renderAlertText(fields, title),
    });
  } catch (e) {
    logger.error("[ALERTE][email] non envoyée", { type: fields.type, message: e.message, code: e.code });
  }
}

/** Journal, webhook et e-mail — les mêmes champs nommés partout. Ne lève jamais. */
async function sendAlert(payload, title) {
  const fields = pickAlertFields(payload);

  logger.error(`[ALERTE] ${title}`, fields);
  await Promise.all([sendWebhook(fields, title), sendEmail(fields, title)]);
}

const sendFraudAlert = (payload = {}) => sendAlert(payload, "Alerte conformité (AML)");

/** Argent : le prestataire et nous ne disons pas la même chose. */
const sendMoneyAlert = (payload = {}) => sendAlert(payload, "Écart d'argent à traiter");

module.exports = { sendFraudAlert, sendMoneyAlert, pickAlertFields, renderAlertHtml };
