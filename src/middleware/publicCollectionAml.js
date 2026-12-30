"use strict";

/**
 * ============================================================================
 * CONTRÔLE AML D'UN ENCAISSEMENT PUBLIC — LE PAYEUR N'A PAS DE COMPTE
 * ============================================================================
 *
 * ── Pourquoi ce contrôle est distinct de `middleware/aml.js` ────────────────
 *
 * `middleware/aml.js` commence par exiger un utilisateur authentifié. Ce
 * chemin-ci sert exactement le cas contraire : quelqu'un qui reçoit un lien de
 * cagnotte et n'a PAS de compte PayNoval. Y rendre l'utilisateur facultatif
 * affaiblirait un contrôle en vigueur sur tous ses appelants, présents et
 * futurs, pour servir un cas qui n'est pas le sien.
 *
 * ── Pourquoi il vit dans Tx-Core et non au bord ─────────────────────────────
 *
 * Il a été écrit dans la passerelle le 2026-09-10, puis descendu ici le même
 * jour avec le reste de l'AML. La raison est la même pour les deux : un
 * contrôle de conformité au bord ne protège que ce qui passe par le bord.
 * Ici, il est sur la route qui crée l'intention d'encaissement — c'est-à-dire
 * devant le seul endroit d'où l'argent peut entrer.
 *
 * Conséquence directe et voulue : le jour où un second appelant (un partenaire,
 * un back-office) atteindra `/api/v1/collections/initiate`, il sera criblé sans
 * que personne ait à y penser. C'est ce qu'une garde au bord ne pouvait pas
 * promettre.
 *
 * ── Ce qui remplace les contrôles fondés sur l'utilisateur ──────────────────
 *
 * Sans compte, il n'y a ni historique, ni niveau de KYC, ni cumul glissant. Il
 * reste trois prises, et ce sont celles que les prestataires de collecte
 * utilisent eux-mêmes :
 *
 *   1. un PLAFOND par contribution — au-dessus, on exige un compte ;
 *   2. le CRIBLAGE du nom déclaré par le contributeur ;
 *   3. la LIMITE PAR ADRESSE IP, portée par le limiteur de la route au bord.
 *
 * ⚠️ Ce n'est pas équivalent au contrôle authentifié, et il ne faut pas le
 * présenter comme tel. Un contributeur anonyme peut fractionner ses versements
 * sous le plafond. La contrepartie est assumée : le plafond est bas, et le
 * rapprochement prestataire — `PROVIDER_INBOUND:<RAIL>` — donne la vue par
 * relevé qui permet de repérer un fractionnement après coup.
 */

const logger = require("../utils/logger");
const { normalizeCurrency } = require("../utils/currency");
const {
  screenTransactionCounterparties,
} = require("../services/risk/sanctionsScreening");

/**
 * Plafond d'une contribution sans compte, PAR DEVISE (2026-12-24).
 *
 * Il valait 250 000 sans dire de quoi : 250 000 F CFA (environ 550 $ CA), mais
 * aussi 250 000 $ CA. Les valeurs ci-dessous représentent le même ordre de
 * grandeur. Une devise sans plafond est REFUSÉE (règle B.2).
 *
 * `PUBLIC_COLLECTION_MAX_AMOUNT_<DEVISE>` remplace une valeur ; l'ancienne
 * `PUBLIC_COLLECTION_MAX_AMOUNT` ne vaut plus que pour le F CFA, sa devise.
 */
const PLAFOND_DEFAUT = Object.freeze({ XOF: 250000, XAF: 250000, CAD: 500, USD: 400, EUR: 350 });

function plafond(devise, env = process.env) {
  if (!Object.prototype.hasOwnProperty.call(PLAFOND_DEFAUT, devise)) return null;
  const brut = env[`PUBLIC_COLLECTION_MAX_AMOUNT_${devise}`] || (devise === "XOF" ? env.PUBLIC_COLLECTION_MAX_AMOUNT : "");
  const valeur = Number(String(brut || "").trim() || NaN);
  return Number.isFinite(valeur) && valeur > 0 ? valeur : PLAFOND_DEFAUT[devise];
}

/** Un seul refus : l'invité n'apprend pas quel contrôle l'a arrêté. */
function refuser(res) {
  return res.status(403).json({
    success: false,
    code: "SCREENING_BLOCKED",
    error: "Cette contribution ne peut pas être acceptée.",
  });
}

async function publicCollectionAml(req, res, next) {
  const corps = req.body || {};
  const montant = Number(corps.amount);
  const devise = normalizeCurrency(corps.currency);
  const limite = plafond(devise);

  if (!Number.isFinite(montant) || montant <= 0) {
    return res.status(400).json({
      success: false,
      code: "INVALID_AMOUNT",
      error: "Montant invalide.",
    });
  }

  if (limite === null) {
    logger.warn("[collections][aml] devise sans plafond invité — refusée", { devise });
    return res.status(403).json({
      success: false,
      code: "PUBLIC_COLLECTION_CURRENCY",
      error: "Cette devise n'est pas acceptée sans compte PayNoval.",
    });
  }

  if (montant > limite) {
    logger.warn("[collections][aml] contribution au-dessus du plafond public", {
      limite,
      devise,
    });

    return res.status(403).json({
      success: false,
      code: "PUBLIC_COLLECTION_LIMIT",
      error:
        "Cette contribution dépasse le plafond applicable sans compte " +
        "PayNoval. Créez un compte pour poursuivre.",
    });
  }

  /**
   * La passerelle envoie le payeur dans `payer`. Lu à la racine, le nom était
   * toujours vide : personne n'était criblé, ou tout le monde était refusé.
   */
  const payeur = corps.payer && typeof corps.payer === "object" ? corps.payer : {};
  const nom = String(payeur.displayName || corps.donorName || corps.recipientName || "").trim();
  const telephone = String(payeur.phone || corps.phoneNumber || "");
  const pays = String(payeur.country || corps.country || "");

  if (!nom) {
    return res.status(400).json({
      success: false,
      code: "PAYER_NAME_REQUIRED",
      error: "Indiquez votre nom complet pour contribuer.",
    });
  }


  /**
   * ⚠️ ÉCHEC EN FERMETURE. Si le criblage est configuré mais tombe en panne, on
   * refuse. Laisser passer « parce que le service ne répond pas » revient à
   * désactiver le contrôle au moment précis où on ne peut plus le vérifier —
   * et personne ne s'en apercevrait, puisque le paiement, lui, aboutirait.
   *
   * Le criblage DÉSACTIVÉ est un autre cas : il rend `enabled: false`, ce qui
   * est un état connu et annoncé au démarrage, pas une panne.
   */
  let criblage;

  try {
    criblage = await screenTransactionCounterparties({
      user: {
        fullName: nom,
        phone: telephone,
        country: pays,
      },
      guest: true,
      amount: montant,
      currencyCode: devise,
      body: corps,
      phoneNumber: telephone,
      destinationCountryISO: pays,
    });
  } catch (err) {
    logger.error("[collections][aml] criblage indisponible — refusé", {
      error: err?.message,
    });

    return res.status(503).json({
      success: false,
      code: "SCREENING_UNAVAILABLE",
      error: "Contrôle de conformité indisponible. Merci de réessayer.",
    });
  }

  if (criblage?.blocked) {
    /**
     * ⚠️ On journalise la DÉCISION et le motif, jamais le nom criblé ni les
     * correspondances : ce sont des données personnelles, et une liste de
     * correspondances de sanctions dans un journal applicatif est une fuite
     * doublée d'un risque de diffamation (règle B.4).
     */
    logger.warn("[collections][aml] contribution bloquée par le criblage", {
      reason: criblage.reason || "SANCTIONS_HIT",
      nbHits: Array.isArray(criblage.hits) ? criblage.hits.length : 0,
    });

    return refuser(res);
  }

  /**
   * « À REVOIR » N'EST PAS « PROPRE » (2026-12-24). Ce verdict n'était pas lu :
   * le paiement passait. Un invité n'a ni compte, ni dossier de revue, ni moyen
   * de fournir une pièce : on n'encaisse pas. Rien ne lui a été débité.
   */
  if (criblage?.reviewRequired) {
    logger.warn("[collections][aml] contribution non vérifiable — refusée", {
      reason: criblage.reason || "REVIEW_REQUIRED",
      consequence: "aucun débit ; l'invité peut créer un compte et payer connecté",
    });

    if (criblage.reason === "SUMSUB_TM_COUNTERPARTY_NAME_MISSING") {
      return res.status(400).json({
        success: false,
        code: "PAYER_NAME_REQUIRED",
        error: "Indiquez votre nom complet pour contribuer.",
      });
    }
    return refuser(res);
  }

  req.publicCollectionScreening = {
    enabled: Boolean(criblage?.enabled),
    checked: Boolean(criblage?.checked),
    reason: criblage?.reason || "",
  };

  return next();
}

module.exports = publicCollectionAml;
module.exports.PLAFOND_DEFAUT = PLAFOND_DEFAUT;
module.exports.plafond = plafond;
