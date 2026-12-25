"use strict";

/**
 * ============================================================================
 * MONTANTS MINIMUM ET MAXIMUM PAR OPÉRATEUR — LECTURE (2026-12-25)
 * ============================================================================
 *
 * Réponse écrite de Monerails : « les montants minimum et maximum dépendent de
 * l'opérateur et sont renvoyés par la liste des opérateurs » (`GET /operators`).
 * Leur documentation publique ne montre PAS le nom de ces champs. Donc :
 *
 *   - on lit une liste FERMÉE d'écritures plausibles, globales ou par sens
 *     (encaissement, versement) ; rien d'autre n'est interprété ;
 *   - un champ absent, illisible, contradictoire ou un minimum au-dessus du
 *     maximum rend INCONNU (`null`), jamais zéro ni une valeur supposée ;
 *   - `fieldNames` rend les NOMS des champs reçus, jamais leurs valeurs : c'est
 *     ce que le journal affiche pour confirmer la vraie forme.
 *
 * Module PUR : aucun réseau, aucune mémoire.
 */

const { fromMinorUnits, normalizeCountry } = require("./monerailsRules");

const DIRECTIONS = Object.freeze({ COLLECTION: "collection", PAYOUT: "payout" });

const DIRECTION_WORDS = Object.freeze({
  collection: ["collection", "collections"],
  payout: ["payout", "payouts"],
});

const GROUPS = Object.freeze(["limits", "amount_limits", "limit", "amounts", "amount"]);

const boundNames = (bound) => [`${bound}_amount`, `${bound}imum_amount`, `amount_${bound}`, bound, `${bound}imum`];

const isRecord = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** Valeurs lisibles d'une borne dans un objet ; `undefined` si contradictoires. */
function readBound(source, names) {
  const values = new Set();
  for (const name of names) {
    const raw = source[name];
    if (raw === undefined || raw === null) continue;
    if (!Number.isSafeInteger(raw) || raw < 0) return undefined;
    values.add(raw);
  }
  if (values.size > 1) return undefined;
  return values.size ? [...values][0] : null;
}

/** Objets où chercher, du plus précis (le sens demandé) au plus général. */
function sourcesFor(item, direction) {
  const words = DIRECTION_WORDS[direction];
  const groups = GROUPS.map((g) => item[g]).filter(isRecord);
  const own = [item, ...groups].flatMap((o) => words.map((w) => o[w])).filter(isRecord);
  const nested = own.flatMap((o) => GROUPS.map((g) => o[g])).filter(isRecord);
  return { specific: [...own, ...nested], general: [item, ...groups], words };
}

function boundOf(item, direction, bound) {
  const { specific, general, words } = sourcesFor(item, direction);
  const plain = boundNames(bound);
  const prefixed = words.flatMap((w) => [
    `${w}_${bound}_amount`,
    `${bound}_${w}_amount`,
    `${w}_${bound}`,
    `${bound}_${w}`,
    `${w}_amount_${bound}`,
  ]);

  const levels = [
    ...specific.map((o) => readBound(o, plain)),
    ...general.map((o) => readBound(o, prefixed)),
    ...general.map((o) => readBound(o, plain)),
  ];

  for (const value of levels) {
    if (value === undefined) return undefined;
    if (value !== null) return value;
  }
  return null;
}

/**
 * Bornes d'UN opérateur pour UN sens, en unités de la devise :
 * `{ min, max }` (une seule des deux peut valoir `null`), ou `null` si inconnu.
 */
function limitsOfOperator(item, direction, currency) {
  if (!isRecord(item) || !DIRECTION_WORDS[direction]) return null;

  const min = boundOf(item, direction, "min");
  const max = boundOf(item, direction, "max");
  if (min === undefined || max === undefined) return null;
  if (min === null && max === null) return null;
  if (max !== null && (max <= 0 || (min !== null && min > max))) return null;

  return {
    min: min === null ? null : fromMinorUnits(min, currency),
    max: max === null ? null : fromMinorUnits(max, currency),
  };
}

const sameText = (a, b) => String(a || "").trim().toUpperCase() === String(b || "").trim().toUpperCase();

/**
 * L'opérateur demandé dans la liste reçue. Une entrée d'un autre pays ou d'une
 * autre devise n'est jamais prise pour la bonne, même si le filtre de la requête
 * avait été ignoré. Deux entrées pour le même opérateur ⇒ inconnu.
 */
function findOperator(list, { code, country, currency }) {
  const items = Array.isArray(list?.data) ? list.data : [];
  const found = items.filter(
    (item) =>
      isRecord(item) &&
      sameText(item.code, code) &&
      sameText(item.currency, currency) &&
      sameCountry(item.country, country)
  );
  return found.length === 1 ? found[0] : null;
}

function sameCountry(received, expected) {
  try {
    return normalizeCountry(received) === normalizeCountry(expected);
  } catch (_e) {
    return false;
  }
}

/** Noms des champs reçus (deux niveaux), triés : pour le journal, sans aucune valeur. */
function fieldNames(list) {
  const names = new Set();
  for (const item of Array.isArray(list?.data) ? list.data : []) {
    if (!isRecord(item)) continue;
    for (const [key, value] of Object.entries(item)) {
      if (!/^[A-Za-z0-9_]{1,40}$/.test(key)) continue;
      names.add(key);
      if (!isRecord(value)) continue;
      for (const inner of Object.keys(value)) {
        if (/^[A-Za-z0-9_]{1,40}$/.test(inner)) names.add(`${key}.${inner}`);
      }
    }
  }
  return [...names].sort().slice(0, 60);
}

module.exports = { DIRECTIONS, limitsOfOperator, findOperator, fieldNames };
