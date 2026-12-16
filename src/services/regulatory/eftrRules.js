"use strict";

/**
 * DÉCLARATION DES TÉLÉVIREMENTS INTERNATIONAUX À CANAFE (EFTR) — règles pures.
 *
 * Sources (CANAFE, lues le 2026-12-16) :
 * - « Reporting electronic funds transfers to FINTRAC » : une entreprise de
 *   services monétaires déclare tout télévirement INTERNATIONAL (envoyé hors du
 *   Canada ou reçu de l'étranger) de 10 000 $ CA ou plus ;
 * - « The 24-hour rule » : plusieurs télévirements de MOINS de 10 000 $ qui,
 *   en 24 heures consécutives, totalisent 10 000 $ ou plus pour le même
 *   demandeur ou le même bénéficiaire forment UNE déclaration ;
 * - délai : 5 jours OUVRABLES après le jour du télévirement (lundi à vendredi,
 *   hors jours fériés).
 *
 * Ce que font Wise et Revolut (inscrits comme entreprises de services
 * monétaires) : détection automatique, échéance suivie, quatre-yeux avant
 * transmission, référence officielle conservée. C'est ce que ce module prépare :
 * il ne transmet RIEN lui-même.
 *
 * ÉCHEC EN FERMETURE : un pays, un montant ou une date illisible n'est jamais
 * « pas international » ni « sous le seuil » — c'est une ANOMALIE, listée pour
 * revue humaine (règle B.2).
 */

const crypto = require("crypto");
const { getCountryKey } = require("../transactions/handlers/corridorValidation");

const EFTR_THRESHOLD_CAD = 10000;
const EFTR_DEADLINE_WORKING_DAYS = 5;
/** Règle du voyage (« travel rule ») : informations à joindre dès 1 000 $ CA. */
const TRAVEL_RULE_THRESHOLD_CAD = 1000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const CANADA = "canada";

const ANOMALY = Object.freeze({
  COUNTRY_UNREADABLE: "COUNTRY_UNREADABLE",
  CAD_AMOUNT_UNREADABLE: "CAD_AMOUNT_UNREADABLE",
  DATE_UNREADABLE: "DATE_UNREADABLE",
  PERSON_UNREADABLE: "PERSON_UNREADABLE",
});

const idOf = (v) => (v == null ? "" : String(v._id ?? v.id ?? v));
const digest = (value) => crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 32);

function decimal(value) {
  if (value == null || value === "") return null;
  const n = Number(typeof value === "object" && value.toString ? value.toString() : value);
  return Number.isFinite(n) ? n : null;
}

/** Instantané du corridor FIGÉ à l'initiation (jamais le corps de la requête). */
function corridorOf(tx) {
  return tx?.metadata?.corridorLock || tx?.meta?.corridorLock || null;
}

/** Date du télévirement : confirmation, sinon exécution. Jamais « maintenant ». */
function transferDateOf(tx) {
  const raw = tx?.confirmedAt || tx?.executedAt || null;
  const d = raw ? new Date(raw) : null;
  return d && Number.isFinite(d.getTime()) ? d : null;
}

/** Bénéficiaire d'un envoi : compte PayNoval, numéro mobile money ou contact Interac. */
function beneficiaryKeyOf(tx) {
  const receiver = idOf(tx?.receiver);
  if (receiver) return `user:${receiver}`;
  const phone = String(tx?.metadata?.externalRecipient?.phoneNumber || "").replace(/[^\d+]/g, "");
  if (phone.length >= 8) return `phone:${digest(phone)}`;
  const c = tx?.metadata?.interacContact || {};
  const contact = String(c.email || c.phone || "").trim().toLowerCase();
  if (contact) return `interac:${digest(contact)}`;
  return "";
}

/**
 * Classe une transaction : télévirement international touchant le Canada ?
 * Rend `{ international, direction, cad, at, requesterKey, beneficiaryKey }`
 * ou `{ anomaly }`. Un envoi Canada → Canada (Interac, carte, PayNoval) n'est
 * pas international ; un envoi entre deux pays étrangers non plus.
 */
function classifyTransfer(tx) {
  const corridor = corridorOf(tx);
  const source = getCountryKey(corridor?.sourceCountry || "");
  const target = getCountryKey(corridor?.targetCountry || "");
  if (!source || !target) return { anomaly: ANOMALY.COUNTRY_UNREADABLE };

  let direction = null;
  if (source === CANADA && target !== CANADA) direction = "outgoing";
  else if (target === CANADA && source !== CANADA) direction = "incoming";
  if (!direction) return { international: false };

  // Le montant en dollars canadiens est TOUJOURS celui du côté canadien du corridor.
  const amount = direction === "outgoing" ? decimal(tx.amountSource) : decimal(tx.amountTarget);
  const currency = String((direction === "outgoing" ? tx.currencySource : tx.currencyTarget) || "").toUpperCase();
  if (currency !== "CAD" || amount == null || amount <= 0) return { anomaly: ANOMALY.CAD_AMOUNT_UNREADABLE };

  const at = transferDateOf(tx);
  if (!at) return { anomaly: ANOMALY.DATE_UNREADABLE };

  const requester = idOf(tx.sender || tx.userId);
  const beneficiaryKey = beneficiaryKeyOf(tx);
  // Envoi : le demandeur est le client canadien ; réception : le bénéficiaire l'est.
  const personOk = direction === "outgoing" ? Boolean(requester) : Boolean(idOf(tx.receiver));
  if (!personOk) return { anomaly: ANOMALY.PERSON_UNREADABLE };

  return {
    international: true,
    direction,
    cad: Math.round(amount * 100) / 100,
    at,
    requesterKey: requester ? `user:${requester}` : "",
    beneficiaryKey,
    subjectUserId: direction === "outgoing" ? requester : idOf(tx.receiver),
  };
}

/**
 * Échéance PRUDENTE : minuit UTC au DÉBUT du 5e jour ouvrable qui suit le jour
 * (UTC) du télévirement. Les jours fériés ne sont pas retranchés et minuit UTC
 * précède la fin de journée dans tout le Canada : l'échéance calculée tombe
 * toujours AVANT ou le jour même de l'échéance légale, jamais après.
 */
function eftrDueAt(transferAt, workingDays = EFTR_DEADLINE_WORKING_DAYS) {
  const d = new Date(Date.UTC(transferAt.getUTCFullYear(), transferAt.getUTCMonth(), transferAt.getUTCDate()));
  let added = 0;
  while (added < workingDays) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) added += 1;
  }
  return d;
}

const groupKeyOf = (parts) => `EFTR:${digest(parts.join("|"))}`;

function report({ direction, grouping, personKey, items, now }) {
  const sorted = [...items].sort((a, b) => a.at - b.at);
  let cumulative = 0;
  let trigger = sorted[sorted.length - 1];
  for (const it of sorted) {
    cumulative += it.cad;
    if (cumulative >= EFTR_THRESHOLD_CAD) {
      trigger = it;
      break;
    }
  }
  const total = Math.round(sorted.reduce((s, it) => s + it.cad, 0) * 100) / 100;
  const ids = sorted.map((it) => it.id);
  return {
    regulator: "CANAFE",
    kind: "EFTR",
    groupKey: groupKeyOf([direction, grouping, personKey, ...ids]),
    direction,
    grouping,
    personKey,
    subjectUserId: sorted[0].subjectUserId,
    transactionIds: ids,
    references: sorted.map((it) => it.reference).filter(Boolean),
    totalCad: total,
    thresholdCad: EFTR_THRESHOLD_CAD,
    windowStart: sorted[0].at,
    windowEnd: sorted[sorted.length - 1].at,
    triggeredAt: trigger.at,
    dueAt: eftrDueAt(trigger.at),
    detectedAt: new Date(now),
  };
}

/**
 * Plan des déclarations à créer pour un lot de transactions CONFIRMÉES.
 *
 * - toute transaction de 10 000 $ CA ou plus ⇒ une déclaration à elle seule ;
 * - les autres, par demandeur puis par bénéficiaire, en fenêtres de 24 heures
 *   consécutives : une fenêtre qui atteint le seuil ⇒ une déclaration. Une
 *   fenêtre encore OUVERTE (moins de 24 h) attend le tour suivant : la
 *   déclaration couvrira alors toutes ses transactions ;
 * - une transaction déjà couverte (`coveredIds`) n'est jamais redéclarée.
 */
function planEftrReports({ transactions = [], coveredIds = [], now = Date.now() } = {}) {
  const covered = new Set(coveredIds.map(String));
  const anomalies = [];
  const items = [];

  for (const tx of transactions) {
    const id = idOf(tx);
    if (!id || covered.has(id)) continue;
    const c = classifyTransfer(tx);
    if (c.anomaly) {
      anomalies.push({ transactionId: id, reference: tx.reference || null, code: c.anomaly });
      continue;
    }
    if (!c.international) continue;
    items.push({ ...c, id, reference: tx.reference || null });
  }

  const reports = [];
  const used = new Set();

  for (const it of items) {
    if (it.cad >= EFTR_THRESHOLD_CAD) {
      reports.push(report({ direction: it.direction, grouping: "single", personKey: it.requesterKey || it.beneficiaryKey, items: [it], now }));
      used.add(it.id);
    }
  }

  // Règle des 24 heures : d'abord par demandeur (le client canadien qui envoie,
  // ou le payeur d'une réception), puis par bénéficiaire.
  for (const axis of ["requesterKey", "beneficiaryKey"]) {
    const groups = new Map();
    for (const it of items) {
      if (used.has(it.id) || it.cad >= EFTR_THRESHOLD_CAD || !it[axis]) continue;
      const key = `${it.direction}|${it[axis]}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(it);
    }
    for (const [key, list] of groups) {
      const [direction, personKey] = [key.slice(0, key.indexOf("|")), key.slice(key.indexOf("|") + 1)];
      list.sort((a, b) => a.at - b.at);
      let i = 0;
      while (i < list.length) {
        if (used.has(list[i].id)) {
          i += 1;
          continue;
        }
        const start = list[i].at.getTime();
        if (start + WINDOW_MS > now) break; // fenêtre encore ouverte : tour suivant
        const window = list.filter((x) => !used.has(x.id) && x.at.getTime() >= start && x.at.getTime() < start + WINDOW_MS);
        const sum = window.reduce((s, x) => s + x.cad, 0);
        if (window.length >= 2 && sum >= EFTR_THRESHOLD_CAD) {
          reports.push(report({ direction, grouping: "aggregate_24h", personKey, items: window, now }));
          for (const x of window) used.add(x.id);
        }
        i += 1;
      }
    }
  }

  return { reports, anomalies };
}

/**
 * Informations du DEMANDEUR qu'exige la règle du voyage (≥ 1 000 $ CA) et que
 * la déclaration reprend : nom, adresse, date de naissance, profession. Rend la
 * liste de ce qui MANQUE au profil (jamais les valeurs elles-mêmes).
 */
function requesterInfoGaps(user) {
  const gaps = [];
  const name = String(user?.fullName || `${user?.firstName || ""} ${user?.lastName || ""}`).trim();
  if (!name) gaps.push("name");
  if (!String(user?.address || "").trim()) gaps.push("address");
  if (!user?.dateOfBirth) gaps.push("dateOfBirth");
  if (!String(user?.occupation || "").trim()) gaps.push("occupation");
  return gaps;
}

module.exports = {
  ANOMALY,
  EFTR_DEADLINE_WORKING_DAYS,
  EFTR_THRESHOLD_CAD,
  TRAVEL_RULE_THRESHOLD_CAD,
  classifyTransfer,
  eftrDueAt,
  planEftrReports,
  requesterInfoGaps,
};
