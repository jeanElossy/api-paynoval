"use strict";

/**
 * ============================================================================
 * GARDE DU CRIBLAGE — ON NE PART PAS EN PRODUCTION SANS CONFRONTER AUX LISTES
 * ============================================================================
 *
 * ── Le défaut mesuré le 2026-09-10 ─────────────────────────────────────────
 *
 * `services/risk/sanctionsScreening.js` fait 1 359 lignes, gère cinq
 * fournisseurs, est branché sur les deux chemins de l'argent — et il est
 * ÉTEINT. `SANCTIONS_SCREENING_ENABLED` n'est renseignée nulle part et vaut
 * `false` par défaut. Rien, nulle part, ne le disait.
 *
 * Aucun bénéficiaire, aucun contributeur, aucun payeur n'est confronté à une
 * liste de sanctions. Le code donne toutes les apparences du contraire : les
 * routes sont montées, le middleware appelle le service, le service répond, les
 * journaux sont propres. C'est le mode de panne le plus coûteux — celui qui a
 * l'air de marcher.
 *
 * ── Pourquoi un garde, et pas simplement une valeur par défaut à `true` ────
 *
 * Parce qu'activer par défaut ne résout rien : sans fournisseur configuré, le
 * service retomberait sur `mock`, qui répond « aucune correspondance » à tout.
 * On aurait remplacé un contrôle éteint par un contrôle qui MENT — strictement
 * pire, puisque les journaux annonceraient alors un criblage actif.
 *
 * La seule réponse honnête est de REFUSER LE DÉMARRAGE : l'exploitant doit
 * choisir un fournisseur. C'est une décision qu'aucun défaut ne peut prendre à
 * sa place.
 *
 * ── Les trois régimes ──────────────────────────────────────────────────────
 *
 *   · `NODE_ENV=production` (ou `SANCTIONS_SCREENING_STRICT=true`)
 *        → criblage éteint ou en `mock` = DÉMARRAGE REFUSÉ.
 *
 *   · développement
 *        → autorisé, mais ANNONCÉ avec sa conséquence à chaque démarrage. On ne
 *          s'habitue pas à un avertissement qui nomme ce qu'il coûte.
 *
 *   · `SANCTIONS_SCREENING_ALLOW_DISABLED=true` en production
 *        → échappatoire NOMMÉE et grep-able, qui journalise en `error`. Elle
 *          existe pour un incident — un fournisseur défaillant qu'on doit
 *          contourner à 3 h du matin — pas pour une mise en service. Une
 *          échappatoire dont on peut lister les usages vaut mieux qu'un garde
 *          qu'on désactive en commentant une ligne.
 *
 * ── Fournisseur sans contrat commercial ────────────────────────────────────
 *
 * `opensanctions` / `yente` s'auto-héberge et consomme les données publiques
 * d'OpenSanctions (listes ONU, UE, OFAC, PEP). C'est la voie qui ne demande
 * aucune signature :
 *
 *     SANCTIONS_SCREENING_ENABLED=true
 *     SANCTIONS_SCREENING_PROVIDER=opensanctions
 *     SANCTIONS_SCREENING_BASE_URL=http://yente:8000
 *     SANCTIONS_SCREENING_DATASET=default
 *     SANCTIONS_SCREENING_FAIL_CLOSED=true
 *
 * Les fournisseurs commerciaux (`sumsub`, `complyadvantage`) restent gérés par
 * le même service et n'exigent que leurs clés.
 */

const VRAI = Object.freeze(["1", "true", "yes", "on"]);

function estVrai(valeur) {
  return VRAI.includes(String(valeur ?? "").trim().toLowerCase());
}

/**
 * ============================================================================
 * LES CINQ RAILS EXTERNES — CE QUI REND L'ÉCHAPPATOIRE CADUQUE
 * ============================================================================
 *
 * ── Pourquoi le criblage et les rails sont liés ICI ────────────────────────
 *
 * L'échappatoire `SANCTIONS_SCREENING_ALLOW_DISABLED` est défendable tant
 * qu'AUCUN rail externe n'est branché : sans prestataire, aucun encaissement ni
 * virement ne part, et le criblage protège un chemin qui n'existe pas.
 *
 * Elle cesse de l'être à la SECONDE où un rail s'active. Or ce moment n'a pas
 * de sonnerie : on pose `ORANGE_BASE_URL` un mardi pour tester, et l'échappatoire
 * posée trois mois plus tôt « en attendant » est toujours là.
 *
 * C'est le mode de défaillance classique du contournement temporaire : il ne
 * survit pas à un oubli, il survit à l'ABSENCE de rappel. On ne confie donc pas
 * ce rappel à la mémoire de l'exploitant — on le rend structurel.
 *
 * ⚠️ CONSÉQUENCE VOULUE : poser la première URL de prestataire fait REFUSER le
 * démarrage tant que le criblage n'est pas réel. Le contrôle de conformité
 * redevient obligatoire exactement quand l'argent commence à bouger.
 *
 * `providerMode.js` applique la règle jumelle dans l'autre sens : un rail
 * déclaré réel sans URL de base ne peut pas payer.
 */
const PREFIXES_RAILS = Object.freeze([
  "ORANGE",
  "MTN",
  "MOOV",
  "WAVE",
  "VISA_DIRECT",
]);

/**
 * Rend la liste des rails dont l'URL de base est renseignée. Fonction PURE.
 *
 * On regarde `<PREFIXE>_BASE_URL` et non `<PREFIXE>_MOCK=false` : c'est l'URL
 * qui déclare l'intention. `providerMode.js` fait la même lecture — « personne
 * ne renseigne l'URL d'Orange pour continuer à simuler ».
 */
function railsBranches(env = process.env) {
  const rails = PREFIXES_RAILS.filter((prefixe) => {
    const url = String(env[`${prefixe}_BASE_URL`] ?? "").trim();
    return url.length > 0;
  });
  /**
   * Monerails (2026-12-16) : depuis le 2026-12-14, TOUT le mobile money réel
   * passe par lui, et les variables `ORANGE_*`, `MTN_*`, `MOOV_*`, `WAVE_*`
   * n'existent plus — cette garde ne voyait donc plus aucun rail, et
   * l'échappatoire serait restée acceptée avec de l'argent réel en mouvement.
   * Une clé RÉELLE (`mr_live_`) déplace de l'argent : elle compte comme un rail
   * branché. Une clé de test (`mr_test_`) n'en déplace aucun (mode test de
   * Monerails) : la recette peut encore tourner avec l'échappatoire.
   */
  if (/^mr_live_/.test(String(env.MONERAILS_API_KEY ?? "").trim())) rails.push("MONERAILS");
  return rails;
}

/** Fournisseurs qui consultent RÉELLEMENT une liste. `mock` n'en fait pas partie. */
const FOURNISSEURS_REELS = Object.freeze([
  "opensanctions",
  "yente",
  "sumsub",
  "complyadvantage",
  "complyadvantage_mesh",
]);

/**
 * Décrit l'état du criblage. Fonction PURE : elle ne lit aucun fichier, ne
 * journalise rien, ne lève rien — elle constate. C'est ce qui la rend testable
 * sans configuration.
 */
function inspecterCriblage(env = process.env) {
  const actif = estVrai(env.SANCTIONS_SCREENING_ENABLED);
  const fournisseur = String(env.SANCTIONS_SCREENING_PROVIDER || "mock")
    .trim()
    .toLowerCase();

  const production = String(env.NODE_ENV || "").trim() === "production";
  const strict = production || estVrai(env.SANCTIONS_SCREENING_STRICT);
  const echappatoire = estVrai(env.SANCTIONS_SCREENING_ALLOW_DISABLED);

  const reel = actif && FOURNISSEURS_REELS.includes(fournisseur);

  /**
   * ⚠️ `FAIL_CLOSED` n'est vérifié QUE si le criblage est réel. Exiger une
   * posture de fermeture d'un criblage éteint n'aurait aucun sens et noierait
   * le vrai message dans un second avertissement.
   */
  const fermeture = estVrai(env.SANCTIONS_SCREENING_FAIL_CLOSED);

  /** « Sumsub » sans ses clés n'interroge personne : le nom ne suffit pas. */
  const clesManquantes =
    fournisseur === "sumsub" &&
    !(String(env.SUMSUB_APP_TOKEN || "").trim() && String(env.SUMSUB_SECRET_KEY || "").trim());

  /** Les rails externes réellement configurés — voir `PREFIXES_RAILS`. */
  const rails = railsBranches(env);

  let motif = "";

  if (!actif) motif = "SANCTIONS_SCREENING_ENABLED absente ou fausse";
  else if (!FOURNISSEURS_REELS.includes(fournisseur)) {
    motif = `fournisseur « ${fournisseur} » — aucune liste réelle n'est consultée`;
  }

  return {
    actif,
    fournisseur,
    reel,
    clesManquantes,
    fermeture,
    strict,
    production,
    echappatoire,
    rails,
    motif,
  };
}

class ScreeningGuardError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScreeningGuardError";
    this.code = "SANCTIONS_SCREENING_REQUIRED";
  }
}

/**
 * Applique le garde. LÈVE en régime strict si le criblage n'est pas réel.
 *
 * @param {object}   [env]
 * @param {object}   [logger]
 * @returns {object} l'état inspecté, pour que l'appelant puisse l'exposer
 */
function assertScreeningReady(env = process.env, logger = console) {
  const etat = inspecterCriblage(env);

  if (etat.reel && etat.clesManquantes) {
    logger.error?.(
      "❌ Criblage sanctions : fournisseur « sumsub » choisi SANS ses clés " +
        "(SUMSUB_APP_TOKEN, SUMSUB_SECRET_KEY) — CONSÉQUENCE : " +
        (etat.fermeture
          ? "chaque opération criblée sera REFUSÉE."
          : "chaque appel échoue et l'opération PASSE sans contrôle.")
    );
    return etat;
  }

  if (etat.reel) {
    logger.info?.(
      `✅ Criblage sanctions actif — fournisseur « ${etat.fournisseur} », ` +
        `posture de panne : ${etat.fermeture ? "FERMETURE" : "ouverture"}.`
    );

    if (!etat.fermeture) {
      logger.warn?.(
        "⚠️ SANCTIONS_SCREENING_FAIL_CLOSED absente ou fausse — CONSÉQUENCE : " +
          "une panne du fournisseur de criblage LAISSE PASSER l'opération. Sur " +
          "le chemin de l'argent, la règle B.2 demande l'inverse."
      );
    }

    return etat;
  }

  const consequence =
    "CONSÉQUENCE : aucun bénéficiaire, aucun contributeur et aucun payeur " +
    "n'est confronté à une liste de sanctions. Les virements et les " +
    "encaissements passent sans ce contrôle.";

  if (etat.strict && !etat.echappatoire) {
    throw new ScreeningGuardError(
      `Criblage sanctions indisponible (${etat.motif}). ${consequence}\n` +
        "  Renseigner SANCTIONS_SCREENING_ENABLED=true et un fournisseur réel " +
        `(${FOURNISSEURS_REELS.join(", ")}).\n` +
        "  Voie sans contrat commercial : `opensanctions` auto-hébergé (yente).\n" +
        "  Contournement d'incident, à ne pas utiliser pour une mise en " +
        "service : SANCTIONS_SCREENING_ALLOW_DISABLED=true."
    );
  }

  /**
   * ⚠️ L'ÉCHAPPATOIRE NE COUVRE PAS UN RAIL BRANCHÉ.
   *
   * Elle est défendable tant qu'aucun prestataire externe n'est joignable.
   * Dès qu'une URL de rail est posée, de l'argent peut sortir ou entrer — et
   * un contournement de conformité posé « en attendant » ne doit pas survivre à
   * ce basculement. Voir l'en-tête de `PREFIXES_RAILS`.
   */
  if (etat.strict && etat.echappatoire && etat.rails.length > 0) {
    throw new ScreeningGuardError(
      `Criblage sanctions indisponible (${etat.motif}) ALORS QUE ` +
        `${etat.rails.length} rail(s) de paiement sont configurés : ` +
        `${etat.rails.join(", ")}. ${consequence}\n` +
        "  SANCTIONS_SCREENING_ALLOW_DISABLED ne couvre PAS ce cas : elle est " +
        "prévue pour un incident sur un service qui ne déplace pas d'argent " +
        "vers l'extérieur.\n" +
        "  De l'argent peut désormais sortir ou entrer par ces rails. Le " +
        "criblage doit être réel avant qu'il ne le fasse.\n" +
        `  Renseigner SANCTIONS_SCREENING_ENABLED=true et un fournisseur réel ` +
        `(${FOURNISSEURS_REELS.join(", ")}), ou retirer les URL de rail / la clé réelle.`
    );
  }

  if (etat.strict && etat.echappatoire) {
    /**
     * ⚠️ `error`, pas `warn`. Une échappatoire de conformité active en
     * production doit apparaître dans ce que la supervision remonte, pas dans
     * ce qu'elle filtre.
     */
    logger.error?.(
      `❌ CRIBLAGE DÉSACTIVÉ EN PRODUCTION PAR ÉCHAPPATOIRE EXPLICITE ` +
        `(${etat.motif}). ${consequence} ` +
        "SANCTIONS_SCREENING_ALLOW_DISABLED doit être retirée dès l'incident " +
        "clos. Elle cessera d'être acceptée dès qu'une URL de rail " +
        `(${PREFIXES_RAILS.map((p) => `${p}_BASE_URL`).join(", ")}) sera posée ` +
        "ou qu'une clé Monerails réelle (mr_live_) sera configurée."
    );

    return etat;
  }

  logger.warn?.(`⚠️ Criblage sanctions inactif (${etat.motif}). ${consequence}`);

  return etat;
}

module.exports = {
  FOURNISSEURS_REELS,
  PREFIXES_RAILS,
  railsBranches,
  ScreeningGuardError,
  inspecterCriblage,
  assertScreeningReady,
};
