"use strict";

/**
 * ============================================================================
 * LA GRILLE PAR CORRIDOR NE FABRIQUE NI MARGE NI COUVERTURE
 * ============================================================================
 *
 * Deux défauts de la journée du 2026-09-16 pèsent sur ce fichier, et ce sont
 * eux qu'il empêche de revivre :
 *
 *   · une marge de change appliquée SANS conversion — un frais caché, absent de
 *     toute ligne de frais donc du reçu ;
 *   · des barèmes produits par produit cartésien pour des opérations qui
 *     n'existent pas (`DEPOSIT · INTERNAL`), approuvés puis inertes.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  MARCHES,
  OPERATEURS_PAR_PAYS,
  devisesServies,
  paysSansOperateur,
  construireGrille,
} = require("../../src/services/pricing/corridorGrid");

const { validateProposedRule } = require("../../src/services/pricing/ruleValidation");

test("⚠️ aucune marge de change sur un corridor en devise identique", () => {
  /**
   * Le moteur impose un taux de 1 quand les deux devises sont identiques : une
   * marge y serait prélevée sans conversion, et n'apparaîtrait sur aucune ligne
   * de frais. Le validateur refuse d'ailleurs une marge en mode PASS_THROUGH.
   */
  for (const r of construireGrille()) {
    const { fromCurrency, toCurrency } = r.scope;

    if (fromCurrency !== toCurrency) continue;

    assert.equal(
      r.fx.mode,
      "PASS_THROUGH",
      `${r.code} applique une marge sans conversion`
    );
    assert.equal(r.fx.markupPercent, 0, r.code);
  }
});

test("la marge s'applique bien là où il y a conversion", () => {
  const converties = construireGrille({ markupPercent: 2 }).filter(
    (r) => r.scope.fromCurrency !== r.scope.toCurrency
  );

  assert.ok(converties.length > 0, "aucun corridor converti dans la grille");

  for (const r of converties) {
    assert.equal(r.fx.mode, "MARKUP_PERCENT", r.code);
    assert.equal(r.fx.markupPercent, 2, r.code);
  }
});

test("TOUTE règle produite passe la validation de gouvernance", () => {
  /**
   * Le défaut mesuré sur le premier script de seed : `provider: "all"` avec
   * `method: "INTERNAL"` était refusé au dépôt, après avoir parcouru toute la
   * grille. Mieux vaut l'apprendre ici qu'en base.
   */
  for (const r of construireGrille()) {
    const verdict = validateProposedRule(r);

    assert.equal(
      verdict.ok,
      true,
      `${r.code} refusée : ${verdict.message || ""}`
    );
  }
});

test("le virement interne reste sur `paynoval`", () => {
  for (const r of construireGrille()) {
    if (r.scope.method !== "INTERNAL") continue;
    assert.equal(r.scope.provider, "paynoval", r.code);
  }
});

test("dépôt et retrait portent TOUJOURS pays ET fournisseur ensemble", () => {
  /**
   * ⚠️ Mesuré dans `computeSpecificity` : `provider` vaut 45 points, `country`
   * seulement 20. Une règle épinglée sur un opérateur SANS pays battrait donc
   * toute règle pays ajoutée ensuite — et ces futurs tarifs seraient
   * silencieusement ignorés. Les deux dimensions voyagent ensemble.
   */
  for (const r of construireGrille()) {
    if (!["DEPOSIT", "WITHDRAW"].includes(r.scope.txType)) continue;

    assert.notEqual(r.scope.provider, "all", r.code);
    assert.notEqual(r.scope.country, "ALL", r.code);
  }
});

test("un dépôt ou un retrait ne change JAMAIS de devise", () => {
  for (const r of construireGrille()) {
    if (!["DEPOSIT", "WITHDRAW"].includes(r.scope.txType)) continue;
    assert.equal(r.scope.fromCurrency, r.scope.toCurrency, r.code);
  }
});

test("aucune règle mobile money pour un pays SANS opérateur", () => {
  /**
   * Le défaut `DEPOSIT · INTERNAL` en une phrase : une case produite par
   * produit cartésien, approuvée, et qui ne se déclenche jamais. Un pays sans
   * opérateur intégré ne doit produire aucune règle mobile money.
   */
  const orphelins = new Set(paysSansOperateur());
  assert.ok(orphelins.size > 0, "le cas n'est plus couvert par les données");

  for (const r of construireGrille()) {
    if (r.scope.method !== "MOBILEMONEY") continue;

    assert.equal(
      orphelins.has(r.scope.country),
      false,
      `${r.code} tarifie un pays sans opérateur intégré`
    );
  }
});

test("seuls les opérateurs du catalogue, et servis dans CE pays par COUNTRY_RULES, apparaissent", () => {
  // Zone XOF ouverte le 2026-12-15 : catalogue unique du mobile money
  // (`monerailsRules.MOBILE_MONEY_OPERATOR_CATALOG`), pays par pays.
  const { MOBILE_MONEY_OPERATOR_CATALOG } = require("../../src/providers/monerails/monerailsRules");
  const { COUNTRY_RULES, getCountryKey } = require("../../src/services/transactions/handlers/corridorValidation");
  const integres = new Set(Object.keys(MOBILE_MONEY_OPERATOR_CATALOG));

  for (const [pays, operateurs] of Object.entries(OPERATEURS_PAR_PAYS)) {
    const servis = new Set(COUNTRY_RULES[getCountryKey(pays)]?.mobileOperators || []);
    for (const o of operateurs) {
      assert.equal(integres.has(o), true, `opérateur hors catalogue : ${o}`);
      assert.equal(servis.has(o), true, `${o} n'est pas servi en ${pays} par COUNTRY_RULES`);
    }
  }
});

test("aucun code de règle en double", () => {
  const codes = construireGrille().map((r) => r.code);
  const uniques = new Set(codes);

  assert.equal(
    codes.length,
    uniques.size,
    "deux règles partagent un code : le contrôle d'existence du seed en raterait une"
  );
});

test("les devises se DÉRIVENT des marchés, elles ne sont pas codées en dur", () => {
  const partiel = [
    { pays: "CI", devise: "XOF", zone: "UEMOA", nom: "Côte d'Ivoire" },
    { pays: "FR", devise: "EUR", zone: "EUROPE", nom: "France" },
  ];

  assert.deepEqual(devisesServies(partiel), ["EUR", "XOF"]);

  const grille = construireGrille({
    marches: partiel,
    operateursParPays: { CI: ["wave"], FR: [] },
  });

  const internes = grille.filter((r) => r.scope.method === "INTERNAL");
  assert.equal(internes.length, 4, "2 devises ⇒ 4 corridors internes");
});

test("chaque marché déclare une devise ISO", () => {
  for (const m of MARCHES) {
    assert.match(m.devise, /^[A-Z]{3}$/, m.pays);
    assert.match(m.pays, /^[A-Z]{2}$/, m.nom);
  }
});

test("V1: the grid markets are exactly the countries Tx-Core serves", () => {
  const { COUNTRY_RULES, getCountryKey } = require("../../src/services/transactions/handlers/corridorValidation");
  const fromGrid = MARCHES.map((m) => getCountryKey(m.pays)).sort();
  assert.deepEqual(fromGrid, Object.keys(COUNTRY_RULES).sort());
  for (const m of MARCHES) {
    assert.equal(COUNTRY_RULES[getCountryKey(m.pays)].accountOpening, m.compte, m.pays);
  }
});

test("V1: a transfer to someone is a TRANSFER, never a withdrawal", () => {
  const grille = construireGrille();
  const codes = new Set(grille.map((r) => r.code));
  // Mobile money : reçu en Côte d'Ivoire, depuis un compte XOF ou CAD, chez les quatre opérateurs.
  for (const op of ["ORANGE", "MTN", "MOOV", "WAVE"]) {
    for (const cur of ["XOF", "CAD"]) assert.ok(codes.has(`TRANSFER_MOBILEMONEY_${op}_CI_${cur}`), `${op} ${cur}`);
  }
  assert.equal(grille.find((r) => r.code === "TRANSFER_MOBILEMONEY_ORANGE_CI_CAD")?.fx.mode, "MARKUP_PERCENT");
  // Carte : reçue au Canada, depuis un compte qui y a droit (CAD).
  assert.ok(codes.has("TRANSFER_CARD_CA_CAD"));
  // Aucun prix pour un corridor refusé : ni carte vers l'Afrique, ni carte
  // depuis un compte africain (XOF), ni dépôt / retrait carte en Côte d'Ivoire.
  for (const code of ["TRANSFER_CARD_CI_CAD", "TRANSFER_CARD_CI_XOF", "TRANSFER_CARD_CA_XOF", "DEPOSIT_CARD_CI", "WITHDRAW_CARD_CI"]) {
    assert.equal(codes.has(code), false, code);
  }
  // Chaque pays garde son dépôt et son retrait.
  for (const code of ["DEPOSIT_CARD_CA", "WITHDRAW_CARD_CA", "WITHDRAW_MOBILEMONEY_CI_WAVE"]) {
    assert.ok(codes.has(code), code);
  }
});

test("périmètre : comptes CI + CA, zone XOF en DESTINATION seulement — aucun barème hors périmètre", () => {
  // V1 = deux pays de COMPTE (2026-11-10) ; zone XOF ouverte en destination le 2026-12-15.
  const DESTINATIONS = ["SN", "BJ", "TG", "BF", "ML", "NE", "GW"];
  const grille = construireGrille();
  const touched = (r) => [r.scope.country, r.scope.fromCountry, r.scope.toCountry].filter(Boolean);
  for (const r of grille) {
    for (const pays of touched(r)) {
      assert.ok(["CI", "CA", "ALL", ...DESTINATIONS].includes(pays), `${r.code} → ${pays}`);
    }
    for (const cur of [r.scope.fromCurrency, r.scope.toCurrency].filter(Boolean)) {
      assert.ok(["XOF", "CAD"].includes(cur), `${r.code} → ${cur}`);
    }
    // Un pays de destination ne reçoit QUE des transferts : jamais de dépôt ni de
    // retrait, jamais comme pays de départ.
    if (DESTINATIONS.some((d) => touched(r).includes(d))) {
      assert.equal(r.scope.txType, "TRANSFER", `${r.code} : un pays de destination ne dépose ni ne retire`);
      assert.equal(DESTINATIONS.includes(r.scope.fromCountry), false, `${r.code} : jamais pays de départ`);
    }
  }
});

test("V1: `reception` of each market = Tx-Core transferPayoutRails", () => {
  const { COUNTRY_RULES, getCountryKey } = require("../../src/services/transactions/handlers/corridorValidation");
  for (const m of MARCHES) {
    const rails = COUNTRY_RULES[getCountryKey(m.pays)].transferPayoutRails;
    assert.deepEqual([...rails].sort(), [...m.reception].sort(), m.pays);
  }
});
