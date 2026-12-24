"use strict";

/**
 * CE QU'UN JOURNAL A LE DROIT DE DIRE D'UNE REQUÊTE (2026-12-24)
 *
 * Trois endroits écrivaient le corps d'une initiation dans le journal : nom,
 * e-mail et téléphone du bénéficiaire, question secrète, puis l'adresse IP. Le
 * masquage procédait par liste noire, donc tout champ nouveau sortait en clair.
 *
 * Ici, une liste BLANCHE : de quoi suivre un incident (rail, montant, devises,
 * pays, devis), rien sur les personnes (règle B.4). Pratique de Stripe : ses
 * journaux portent l'identifiant de l'objet, pas la personne.
 */
const FACTS = Object.freeze([
  "funds",
  "destination",
  "provider",
  "method",
  "txType",
  "amount",
  "currencySource",
  "currencyTarget",
  "fromCountry",
  "toCountry",
  "quoteId",
]);

function requestFacts(body) {
  const facts = {};
  for (const key of FACTS) {
    const value = body?.[key];
    if (typeof value === "string" || typeof value === "number") facts[key] = String(value).slice(0, 64);
  }
  return facts;
}

module.exports = { requestFacts, FACTS };
