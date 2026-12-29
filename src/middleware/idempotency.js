"use strict";

/**
 * ============================================================================
 * IDEMPOTENCE DE L'API — SÉMANTIQUE STRIPE
 * ============================================================================
 *
 * Quatre situations, quatre réponses distinctes :
 *
 *   1. clé inconnue                    → on exécute, et on fige la réponse ;
 *   2. clé connue, même requête, finie → on rend la RÉPONSE D'ORIGINE, à
 *                                        l'identique (en-tête `Idempotency-Replayed`) ;
 *   3. clé connue, requête DIFFÉRENTE  → 400. Rendre la réponse du premier
 *                                        virement à un second, différent, serait
 *                                        mentir au client ;
 *   4. clé connue, traitement en cours → 409. Deux exécutions simultanées de la
 *                                        même intention n'ont aucun sens ; on
 *                                        demande de réessayer.
 *
 * CE QUI N'EST PAS FIGÉ, ET POURQUOI
 * ----------------------------------
 * Les réponses 5xx ne sont pas conservées : une panne serveur n'est pas un
 * résultat. Figer un 500 condamnerait le client à recevoir éternellement la même
 * erreur pour une intention parfaitement valide. La clé est donc libérée, et le
 * rejeu suivant repart proprement. C'est exactement la règle de Stripe.
 *
 * Les réponses 4xx, elles, SONT figées : un refus pour solde insuffisant ou
 * bénéficiaire invalide est un résultat stable, que rejouer ne changera pas.
 */

const { getTxConn } = require("../config/db");
const buildIdempotencyRecordModel = require("../models/IdempotencyRecord");

const {
  extractIdempotencyKey,
  isValidIdempotencyKey,
  buildScope,
  computeRequestFingerprint,
  MIN_KEY_LENGTH,
  MAX_KEY_LENGTH,
} = require("../utils/idempotencyKeys");

const { IN_PROGRESS_LEASE_MS } = buildIdempotencyRecordModel;

let logger = console;
try {
  logger = require("../logger");
} catch {}

/** Résolution paresseuse : la connexion n'existe pas au chargement du module. */
function getModel() {
  return buildIdempotencyRecordModel(getTxConn());
}

function resolveUserId(req) {
  return String(
    req?.user?._id || req?.user?.id || req?.userId || "anonymous"
  );
}

/**
 * Une clé est-elle exigée ?
 *
 * NON PAR DÉFAUT — et ce défaut est un correctif, pas un relâchement.
 *
 * La première version de ce fichier exigeait la clé par défaut, au nom du
 * « refus par défaut ». C'était une erreur de raisonnement. Le refus par défaut
 * protège une FRONTIÈRE DE SÉCURITÉ — authentification, autorisation,
 * signature — là où l'incertitude doit coûter à l'appelant. Ici il ne s'agit
 * pas d'une frontière de sécurité mais d'une NÉGOCIATION DE COMPATIBILITÉ avec
 * un parc installé qu'on ne met pas à jour d'un claquement de doigts. Un défaut
 * strict n'y protège personne : il coupe.
 *
 * Ce qu'il a effectivement coupé : la variable n'étant déclarée dans aucun
 * `.env`, le mode strict était ACTIF, et `/confirm`, `/cancel` et `/refund`
 * répondaient 400 à toute application mobile — y compris la plus récente, qui
 * n'envoie la clé que sur `/initiate`.
 *
 * Le régime des grandes plateformes est précisément l'inverse :
 *   - Stripe : `Idempotency-Key` FACULTATIF sur tous les POST, honoré quand il
 *     est présent — jamais de 400 pour son absence.
 *   - PayPal : `PayPal-Request-Id` facultatif, même posture.
 *   - Wise   : `X-idempotence-uuid` EXIGÉ, mais sur la seule CRÉATION de
 *     virement — pas sur les transitions d'état qui suivent.
 *
 * D'où la règle retenue ici : la clé est honorée partout où elle est envoyée,
 * et l'exigence s'active par `IDEMPOTENCY_REQUIRED=true` — sans redéploiement —
 * le jour où le parc mobile l'envoie. Les transitions d'état (`confirm`,
 * `cancel`, `refund`) restent de toute façon protégées par la machine à états
 * et ses drapeaux (`fundsCaptured`, `beneficiaryCredited`, `reserveReleased`) ;
 * c'est `initiate`, qui CRÉE un document et réserve des fonds, qui a réellement
 * besoin de la clé.
 *
 * Chaque route peut forcer sa propre exigence via `idempotency({ required })`,
 * indépendamment de la variable d'environnement — voir `transactionsRoutes`.
 */
function idempotencyIsRequired() {
  const raw = process.env.IDEMPOTENCY_REQUIRED;
  if (raw != null && String(raw).trim() !== "") {
    return String(raw).toLowerCase() === "true";
  }
  /**
   * Non configurée (2026-12-29) : EXIGÉE sur un serveur déployé
   * (`NODE_ENV=production`), SOUPLE en développement et en test. Fail-closed :
   * une variable oubliée en production ne doit pas laisser créer un virement
   * sans clé d'idempotence (pratique de Wise sur la création). Sur Render la
   * variable est déjà posée à `true` : ce défaut ne change rien, il protège un
   * futur déploiement.
   */
  return String(process.env.NODE_ENV || "").toLowerCase() === "production";
}

/**
 * @param {object} options
 * @param {boolean} [options.required]  Force l'exigence pour cette route.
 *                                      Par défaut : la valeur d'environnement.
 */
function idempotency({ required } = {}) {
  return async function idempotencyMiddleware(req, res, next) {
    const rawKey = extractIdempotencyKey(req);

    if (!rawKey) {
      const mustHaveKey = required === undefined ? idempotencyIsRequired() : required;

      if (!mustHaveKey) {
        /**
         * On ne devine pas l'adoption du parc : on la MESURE. Cette trace est
         * la seule façon de savoir quand `IDEMPOTENCY_REQUIRED=true` devient
         * sûr — on bascule quand elle ne sort plus depuis plusieurs jours, pas
         * quand on pense que le parc a suivi.
         */
        logger.info?.("[IDEMPOTENCY] requete sans cle (mode souple)", {
          method: req.method,
          path: req.baseUrl ? `${req.baseUrl}${req.path}` : req.path,
          userId: resolveUserId(req),
          appVersion: String(req.headers["x-app-version"] || "inconnue"),
          platform: String(req.headers["x-app-platform"] || "inconnue"),
        });

        return next();
      }

      return res.status(400).json({
        success: false,
        status: 400,
        message:
          "En-tête Idempotency-Key requis sur cette opération. " +
          "Il garantit qu'un rejeu ne produit pas un second mouvement.",
      });
    }

    if (!isValidIdempotencyKey(rawKey)) {
      return res.status(400).json({
        success: false,
        status: 400,
        message:
          `Idempotency-Key invalide (${MIN_KEY_LENGTH} à ${MAX_KEY_LENGTH} caractères, ` +
          "lettres, chiffres, point, tiret, souligné, deux-points).",
      });
    }

    /**
     * On EXPOSE la clé validée aux handlers.
     *
     * Sans cette ligne, les handlers ne la voyaient que si elle arrivait par le
     * CORPS — or le client mobile ne l'envoie que par l'EN-TÊTE. Le champ
     * `Transaction.idempotencyKey` restait vide, et les index uniques partiels
     * qui s'appuient dessus ne s'appliquaient à aucune transaction réelle.
     * C'est exactement le filet invoqué plus bas, quand le registre est
     * indisponible (`return next()`).
     */
    req.idempotencyKey = rawKey;

    const userId = resolveUserId(req);
    const method = req.method;
    const path = req.baseUrl ? `${req.baseUrl}${req.path}` : req.path;

    const scope = buildScope({ userId, method, path });
    const fingerprint = computeRequestFingerprint({ method, path, body: req.body });

    let IdempotencyRecord;
    try {
      IdempotencyRecord = getModel();
    } catch (err) {
      /**
       * Registre indisponible ⇒ on refuse (2026-12-24). La requête passait, au
       * motif que des index uniques prennent le relais : vrai pour l'initiation,
       * faux pour les autres opérations. Le client réessaie avec la même clé.
       */
      logger.error?.("[IDEMPOTENCY] registre indisponible, opération refusée", { message: err?.message });
      return res.status(503).json({
        success: false,
        status: 503,
        code: "IDEMPOTENCY_UNAVAILABLE",
        message: "Service momentanément indisponible. Aucun mouvement n'a eu lieu, réessayez.",
      });
    }

    let record = null;

    try {
      record = await IdempotencyRecord.create({
        scope,
        key: rawKey,
        requestFingerprint: fingerprint,
        status: "in_progress",
        userId,
        method,
        path,
        startedAt: new Date(),
      });
    } catch (err) {
      if (err?.code !== 11000) return next(err);

      const existing = await IdempotencyRecord.findOne({ scope, key: rawKey }).lean();

      if (!existing) {
        // Libérée à l'instant par l'autre requête : laisser passer sans clé
        // enregistrée rouvrait le doublon. Le client réessaie.
        return res.status(409).json({
          success: false,
          status: 409,
          message:
            "Une requête portant cette Idempotency-Key est déjà en cours de traitement.",
        });
      }

      if (existing.requestFingerprint !== fingerprint) {
        return res.status(400).json({
          success: false,
          status: 400,
          message:
            "Cette Idempotency-Key a déjà été utilisée avec des paramètres différents. " +
            "Utilisez une clé distincte pour une opération distincte.",
        });
      }

      if (existing.status === "completed") {
        res.setHeader("Idempotency-Replayed", "true");
        return res
          .status(existing.responseStatus || 200)
          .json(existing.responseBody ?? { success: true });
      }

      const staleBefore = Date.now() - IN_PROGRESS_LEASE_MS;

      if (new Date(existing.startedAt || 0).getTime() > staleBefore) {
        return res.status(409).json({
          success: false,
          status: 409,
          message:
            "Une requête portant cette Idempotency-Key est déjà en cours de traitement.",
        });
      }

      /**
       * Bail expiré : le processus qui tenait la clé n'a jamais conclu. On la
       * reprend — mais uniquement si personne d'autre ne l'a fait entre-temps,
       * d'où la garde sur `startedAt` dans le filtre.
       */
      const taken = await IdempotencyRecord.findOneAndUpdate(
        { scope, key: rawKey, status: "in_progress", startedAt: existing.startedAt },
        { $set: { startedAt: new Date(), requestFingerprint: fingerprint } },
        { returnDocument: "after" }
      );

      if (!taken) {
        return res.status(409).json({
          success: false,
          status: 409,
          message:
            "Une requête portant cette Idempotency-Key est déjà en cours de traitement.",
        });
      }

      record = taken;
    }

    /**
     * Interception de la réponse. On ne peut pas figer ce qu'on n'a pas vu :
     * c'est ici, et seulement ici, qu'on sait ce que le contrôleur a répondu.
     */
    const originalJson = res.json.bind(res);
    let settled = false;

    res.json = (body) => {
      if (settled) return originalJson(body);
      settled = true;

      const statusCode = res.statusCode || 200;

      /**
       * A DELIBERATE service-control refusal (maintenance 503, update required
       * 426 — docs/architecture/service-control.md) says nothing about THIS
       * request: it was refused before running. Freezing the 426 would answer
       * "update required" for 24 h to the same key replayed after the update.
       */
      const deliberateRefusal = Boolean(res.getHeader && res.getHeader("X-PayNoval-Service-Control"));

      const persist =
        statusCode >= 500 || deliberateRefusal
          ? IdempotencyRecord.deleteOne({ scope, key: rawKey })
          : IdempotencyRecord.updateOne(
              { scope, key: rawKey },
              {
                $set: {
                  status: "completed",
                  responseStatus: statusCode,
                  responseBody: body,
                  completedAt: new Date(),
                },
              }
            );

      // La réponse ne dépend pas de l'écriture du registre : mieux vaut un
      // client servi et une clé non figée que l'inverse.
      persist.catch((err) =>
        logger.warn?.("[IDEMPOTENCY] enregistrement de la réponse impossible", {
          message: err?.message,
        })
      );

      return originalJson(body);
    };

    /**
     * Réponse envoyée autrement qu'en JSON : la clé est libérée.
     *
     * ⚠️ « finish », et surtout pas « close » (2026-12-24) : « close » part aussi
     * quand le TÉLÉPHONE coupe alors que le paiement est encore en cours ici. La
     * clé était alors effacée, et le nouvel essai du client lançait un second
     * paiement. Si le processus meurt, le bail expire et la clé se libère seule.
     */
    res.on("finish", () => {
      if (settled) return;
      settled = true;

      IdempotencyRecord.deleteOne({ scope, key: rawKey }).catch(() => {});
    });

    return next();
  };
}

module.exports = idempotency;
module.exports.idempotencyIsRequired = idempotencyIsRequired;
