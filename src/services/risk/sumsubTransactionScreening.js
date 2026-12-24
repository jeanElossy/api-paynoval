"use strict";

/**
 * ============================================================================
 * CRIBLAGE PAR SUMSUB — LA TRANSACTION ET SA CONTREPARTIE (2026-12-15)
 * ============================================================================
 *
 * Défaut corrigé : avec `SANCTIONS_SCREENING_PROVIDER=sumsub`, le criblage
 * relançait seulement le contrôle de l'EXPÉDITEUR (`/recheck/aml`, asynchrone)
 * et rendait « aucune correspondance » — le nom du DESTINATAIRE n'était jamais
 * criblé et l'envoi passait. Un contrôle qui répond toujours « propre » n'est
 * pas un contrôle (règle B.1).
 *
 * Désormais (pratique des fintechs : la contrepartie est criblée AVANT que
 * l'argent bouge) : la transaction est soumise à la surveillance des
 * transactions de Sumsub (KYT), en mode SYNCHRONE, avec la contrepartie (nom
 * du bénéficiaire, pays). Sumsub applique ses règles (dont le criblage des
 * contreparties sur les listes de sanctions) et rend une décision.
 *
 * Décision, en FERMETURE — Sumsub fournit le signal, Tx-Core décide :
 *   - `GREEN` + revue terminée, sans action de rejet ⇒ propre ;
 *   - `RED` ou action `reject` ⇒ BLOQUÉ ;
 *   - en attente, à revoir, attente du client, ou réponse illisible ⇒ REVUE
 *     (jamais « propre » par défaut) ;
 *   - expéditeur sans identifiant Sumsub ⇒ non vérifiable ⇒ REVUE ;
 *   - panne réseau ou refus HTTP ⇒ lève : le criblage applique sa politique de
 *     fermeture (`SANCTIONS_SCREENING_FAIL_CLOSED`).
 *
 * Données envoyées : le minimum. Nom et pays du bénéficiaire ; son numéro n'est
 * JAMAIS envoyé en clair, seulement son empreinte (règles de vélocité). Aucune
 * réponse brute n'est journalisée ni conservée.
 *
 * Point d'accès : `POST /resources/api/tm/applicants/{applicantId}/txns`,
 * corps `{ options: { async: false }, data: {...} }` (docs.sumsub.com,
 * « Submit transaction with async scoring », lu le 2026-12-15).
 */

const crypto = require("crypto");

/** Pays servis : ISO 3166-1 alpha-2 → alpha-3 (format d'adresse de Sumsub). */
const ALPHA3 = Object.freeze({
  CI: "CIV",
  CA: "CAN",
  SN: "SEN",
  BJ: "BEN",
  TG: "TGO",
  BF: "BFA",
  ML: "MLI",
  NE: "NER",
  GW: "GNB",
});

function str(v) {
  return String(v ?? "").trim();
}

function alpha3Of(value) {
  const s = str(value).toUpperCase();
  if (ALPHA3[s]) return ALPHA3[s];
  if (/^[A-Z]{3}$/.test(s) && Object.values(ALPHA3).includes(s)) return s;
  return null;
}

/** Empreinte non réversible d'un identifiant de compte (numéro mobile money). */
function accountHash(value) {
  const digits = str(value).replace(/[^\d+]/g, "");
  if (!digits) return null;
  return crypto.createHash("sha256").update(`paynoval:counterparty:${digits}`).digest("hex");
}

function firstName(entity) {
  const names = entity?.properties?.name;
  return Array.isArray(names) && names.length ? str(names[0]) : "";
}

function firstCountry(entity) {
  const countries = entity?.properties?.country;
  return Array.isArray(countries) && countries.length ? countries[0] : "";
}

/** Un dépôt ENTRE chez PayNoval ; déclaré « sortant », il faussait les règles de Sumsub. */
function isDeposit(body) {
  return str(body?.destination).toLowerCase() === "paynoval" && str(body?.funds).toLowerCase() !== "paynoval";
}

/**
 * Corps de la transaction soumise à Sumsub. PUR.
 * @returns {{ ok: true, body } | { ok: false, reason }}
 */
function buildTransactionPayload({ txnId, externalUserId, recipient, amount, currency, phoneNumber, direction = "out", now = new Date() }) {
  const fullName = firstName(recipient);
  const value = Number(amount);
  const currencyCode = str(currency).toUpperCase();

  if (!str(txnId) || !str(externalUserId)) return { ok: false, reason: "SUMSUB_TM_IDENTIFIERS_MISSING" };
  if (!fullName) return { ok: false, reason: "SUMSUB_TM_COUNTERPARTY_NAME_MISSING" };
  if (!Number.isFinite(value) || value <= 0 || !/^[A-Z]{3}$/.test(currencyCode)) {
    return { ok: false, reason: "SUMSUB_TM_AMOUNT_INVALID" };
  }

  const country = alpha3Of(firstCountry(recipient));
  const hash = accountHash(phoneNumber);

  const counterparty = {
    type: "individual",
    fullName,
    ...(country ? { address: { country } } : {}),
    ...(hash ? { paymentMethod: { type: "eWallet", accountIdHash: hash } } : {}),
  };

  // Date au format attendu : « yyyy-MM-dd HH:mm:ss+0000 » (UTC).
  const iso = new Date(now).toISOString();
  const txnDate = `${iso.slice(0, 10)} ${iso.slice(11, 19)}+0000`;

  return {
    ok: true,
    body: {
      options: { async: false },
      data: {
        txnId: str(txnId),
        txnDate,
        type: "finance",
        info: { direction, amount: value, currencyType: "fiat", currencyCode },
        applicant: { externalUserId: str(externalUserId) },
        counterparty,
      },
    },
  };
}

/**
 * Décision tirée de la réponse de Sumsub. PUR, en fermeture.
 * @returns {{ blocked: boolean, reviewRequired: boolean, reason: string }}
 */
function decideFromSumsubTransaction(response) {
  const review = response?.review || response?.data?.review || {};
  const answer = str(review?.reviewResult?.reviewAnswer).toUpperCase();
  const status = str(review?.reviewStatus).toLowerCase();
  const action = str(response?.scoringResult?.action || response?.data?.scoringResult?.action).toLowerCase();

  if (answer === "RED" || action === "reject") {
    return { blocked: true, reviewRequired: false, reason: "SUMSUB_TM_REJECTED" };
  }
  if (answer === "GREEN" && status === "completed" && action !== "onhold" && action !== "awaituser") {
    return { blocked: false, reviewRequired: false, reason: "SUMSUB_TM_APPROVED" };
  }
  if (status === "onhold" || action === "onhold") {
    return { blocked: false, reviewRequired: true, reason: "SUMSUB_TM_ON_HOLD" };
  }
  return { blocked: false, reviewRequired: true, reason: "SUMSUB_TM_NOT_APPROVED" };
}

/**
 * Soumet la transaction et rend un résultat au format du criblage.
 * `request` : fonction signée `({ method, path, body }) => data` (injectée).
 */
async function screenWithSumsubTransactionMonitoring({ queries, input, applicantId, request, newTxnId = () => crypto.randomUUID() }) {
  const externalUserId = str(input?.user?._id || input?.user?.id);

  if (!str(applicantId) || !externalUserId) {
    return { type: "sumsub_tm", checked: false, hits: [], reviewRequired: true, reason: "SUMSUB_APPLICANT_ID_MISSING" };
  }

  const built = buildTransactionPayload({
    txnId: `pnv-${newTxnId()}`,
    externalUserId,
    recipient: queries?.recipient,
    amount: input?.amount,
    currency: input?.currencyCode,
    phoneNumber: input?.phoneNumber,
    direction: isDeposit(input?.body) ? "in" : "out",
  });

  if (!built.ok) {
    return { type: "sumsub_tm", checked: false, hits: [], reviewRequired: true, reason: built.reason };
  }

  const response = await request({
    method: "POST",
    path: `/resources/api/tm/applicants/${encodeURIComponent(str(applicantId))}/txns`,
    body: built.body,
  });

  const decision = decideFromSumsubTransaction(response);
  return {
    type: "sumsub_tm",
    checked: true,
    hits: [],
    blocked: decision.blocked,
    reviewRequired: decision.reviewRequired,
    reason: decision.reason,
  };
}

/**
 * PAYEUR INVITÉ, SANS COMPTE (2026-12-24). Le criblage exigeait un dossier
 * Sumsub que l'invité n'a pas : il rendait « à revoir », que personne ne lisait,
 * et le paiement passait sans aucun contrôle. Sumsub accepte une opération pour
 * une personne inconnue de lui (« Submit transaction for non-existing
 * applicant ») : l'invité est criblé par son nom, avec un identifiant tiré de
 * l'empreinte de son numéro — jamais le numéro lui-même.
 */
const GUEST_PATH = "/resources/applicants/-/kyt/txns/-/data";

async function screenGuestPayerWithSumsub({ input, request, newTxnId = () => crypto.randomUUID() }) {
  const payer = str(input?.user?.fullName);
  const hash = accountHash(input?.phoneNumber);

  const built = buildTransactionPayload({
    txnId: `pnv-guest-${newTxnId()}`,
    externalUserId: `guest-${(hash || crypto.createHash("sha256").update(`paynoval:guest:${payer}`).digest("hex")).slice(0, 40)}`,
    recipient: { properties: { name: [payer], country: [str(input?.user?.country)] } },
    amount: input?.amount,
    currency: input?.currencyCode,
    phoneNumber: input?.phoneNumber,
  });
  if (!built.ok) return { type: "sumsub_tm", checked: false, hits: [], reviewRequired: true, reason: built.reason };

  const { data } = built.body;
  const response = await request({
    method: "POST",
    path: GUEST_PATH,
    body: {
      ...data,
      info: { ...data.info, direction: "in" },
      applicant: { ...data.applicant, type: "individual", fullName: payer },
    },
  });

  return { type: "sumsub_tm", checked: true, hits: [], ...decideFromSumsubTransaction(response) };
}

module.exports = {
  GUEST_PATH,
  screenGuestPayerWithSumsub,
  ALPHA3,
  alpha3Of,
  accountHash,
  buildTransactionPayload,
  decideFromSumsubTransaction,
  screenWithSumsubTransactionMonitoring,
};
