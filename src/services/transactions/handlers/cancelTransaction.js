// File: src/services/transactions/handlers/cancelController.js
"use strict";

const { treasurySystemTypeForMode } = require("../../treasuryRegistry");
const createError = require("http-errors");
const { getTxMetrics } = require("../../txMetrics");

const runtime = require("../shared/runtime");
const { restorePromotion } = require("../../promotions/promotionRedemption");
const { logTransaction, releaseSenderReserve, chargeCancellationFee, convertAmount, resolveTreasuryFromSystemType, normalizeTreasurySystemType, startTxSession, maybeSessionOpts, assertTransition, runInTransaction, safeAbort, safeEndSession } = runtime;

/** Le taux réellement appliqué se déduit des montants — il ne s'invente pas. */
const { tauxEffectif } = require("../../../utils/money");

/**
 * Modèles liés PARESSEUSEMENT : chaque accès de propriété va chercher le
 * modèle au moment de l'usage. Les déstructurer directement résolvait la
 * connexion Mongo au chargement du fichier, ce qui rendait ce module
 * impossible à charger hors d'un serveur démarré.
 */
const { Transaction } = runtime.lazyModels(["Transaction"]);

const { notifyTransactionEvent } = require("../transactionNotificationService");
const { publishDomainEvent } = require("../../events/publisher");
const { sanitize, toFloat, round2 } = require("../shared/helpers");
const { auditLogLost } = require("../shared/auditLogLost");

const INTERNAL_FLOW = "PAYNOVAL_INTERNAL_TRANSFER";

const OUTBOUND_EXTERNAL_FLOWS = new Set([
  "PAYNOVAL_TO_MOBILEMONEY_PAYOUT",
  "PAYNOVAL_TO_CARD_PAYOUT",
]);

const FEES_TREASURY_SYSTEM_TYPE = "FEES_TREASURY";
const FEES_TREASURY_LABEL = "PayNoval Fees Treasury";

const FEES_TREASURY_DEFAULT_CURRENCY = String(
  process.env.FEES_TREASURY_DEFAULT_CURRENCY || "CAD"
)
  .trim()
  .toUpperCase();

function normalizeStatus(status) {
  return String(status || "").trim().toLowerCase();
}

function isInternalTransfer(tx) {
  return tx?.flow === INTERNAL_FLOW;
}

function isOutboundExternalPayout(tx) {
  return OUTBOUND_EXTERNAL_FLOWS.has(String(tx?.flow || ""));
}

function getAuthedUserId(req) {
  return String(req.user?.id || req.user?._id || req.user?.userId || "").trim();
}

function assertTxOwner({ req, tx }) {
  const userId = getAuthedUserId(req);

  const allowedIds = [
    tx?.sender,
    tx?.receiver,
    tx?.receiverUserId,
    tx?.createdBy,
    tx?.ownerUserId,
    tx?.userId,
    tx?.user,
  ]
    .map((v) => String(v || "").trim())
    .filter(Boolean);

  if (!userId || !allowedIds.includes(userId)) {
    throw createError(403, "Vous n’êtes pas autorisé à annuler cette transaction.");
  }
}

function resolveFeesTreasuryMeta(tx) {
  // En simulation, la trésorerie fictive, toujours : l'environnement de simulation
  // n'a aucune trésorerie réelle, et un identifiant stocké n'y fait pas foi.
  const sandbox = tx?.mode === "sandbox";
  const treasurySystemType = normalizeTreasurySystemType(
    sandbox
      ? treasurySystemTypeForMode(tx?.treasurySystemType || FEES_TREASURY_SYSTEM_TYPE, "sandbox")
      : tx?.treasurySystemType || FEES_TREASURY_SYSTEM_TYPE
  );

  const treasuryUserId = String(
    (sandbox ? null : tx?.treasuryUserId) || resolveTreasuryFromSystemType(treasurySystemType) || ""
  ).trim();

  const treasuryLabel = String(tx?.treasuryLabel || FEES_TREASURY_LABEL).trim();

  if (!treasuryUserId) {
    throw createError(500, `Treasury introuvable pour ${treasurySystemType}`);
  }

  return {
    treasuryUserId,
    treasurySystemType,
    treasuryLabel,
  };
}

/**
 * ══════════════════════════════════════════════════════════════════════════
 * FRAIS D'ANNULATION — UN SEUL CALCUL, CELUI QUI EST AFFICHÉ (2026-11-04)
 * ══════════════════════════════════════════════════════════════════════════
 *
 * Cette route prélevait une TROISIÈME table codée en dur (`getStaticCancellation
 * Fee` : 300 XOF / XAF, 2,99 CAD / USD / EUR, 0 sinon), différente de ce que
 * l'app affichait (`/fees/simulate` : barème du back-office, puis la table de
 * `config/cancellationFees.js`). Mesuré : en EUR, affiché 0, prélevé 2,99 ; en
 * GBP, rien du tout.
 *
 * Décisions de l'utilisateur (2026-11-04) :
 *   - le montant vient du barème du back-office, sinon de la table unique des
 *     six devises — exactement le calcul de `/fees/simulate`
 *     (`cancellation.service.resolveCancellationFeeAmounts`) ;
 *   - seule l'annulation DÉCIDÉE PAR L'EXPÉDITEUR est facturée : un refus du
 *     destinataire, et l'expiration, rendent tout l'argent ;
 *   - un montant introuvable REFUSE l'annulation (503) au lieu de la rendre
 *     gratuite. Les fonds ne restent pas bloqués pour autant : l'expiration
 *     les libère, sans frais.
 */
async function resolveCancelFee({ tx, sourceCurrency, grossSource, cancelledBySender }) {
  if (!cancelledBySender) {
    return {
      cancellationFee: 0,
      cancellationFeeType: "fixed",
      cancellationFeePercent: 0,
      cancellationFeeId: null,
      cancellationFeeSource: "RECIPIENT_REFUSAL_FREE",
    };
  }

  const { resolveCancellationFeeAmounts } = require("../../cancellation.service");
  const fee = await resolveCancellationFeeAmounts({ tx, sourceCurrency, grossSource });

  return {
    cancellationFee: round2(fee.cancellationFee),
    cancellationFeeType: fee.cancellationFeeType || "fixed",
    cancellationFeePercent: Number(fee.cancellationFeePercent || 0) || 0,
    cancellationFeeId: fee.cancellationFeeId || null,
    cancellationFeeSource: fee.cancellationFeeSource || "unknown",
  };
}

async function resolveTreasuryCreditInCad({ cancellationFee, sourceCurrency }) {
  let treasuryFeeAmount = cancellationFee;
  let treasuryFeeCurrency = sourceCurrency;
  let treasuryConversionRate = 1;

  if (cancellationFee <= 0) {
    return {
      treasuryFeeAmount,
      treasuryFeeCurrency,
      treasuryConversionRate,
    };
  }

  if (
    FEES_TREASURY_DEFAULT_CURRENCY &&
    FEES_TREASURY_DEFAULT_CURRENCY !== sourceCurrency
  ) {
    try {
      const converted = await convertAmount(
        sourceCurrency,
        FEES_TREASURY_DEFAULT_CURRENCY,
        cancellationFee
      );

      const convertedAmount = round2(toFloat(converted?.converted, 0));
      const convertedRate = Number(converted?.rate || 0) || 0;

      if (convertedAmount > 0) {
        treasuryFeeAmount = convertedAmount;
        treasuryFeeCurrency = FEES_TREASURY_DEFAULT_CURRENCY;

        /**
         * ⚠️ `convertedRate || 1` inscrivait « 1 pour 1 » dans un champ d'audit
         * alors qu'on venait de convertir entre deux devises différentes. Le
         * taux se DÉDUIT du couple (avant, après) — voir `utils/money.js`.
         *
         * ⚠️ Le `catch` juste en dessous garde, lui, un taux de 1 À BON DROIT :
         * il n'y a alors eu AUCUNE conversion, les frais restent dans la devise
         * source, et 1 y est la vérité. Ne pas « harmoniser » les deux.
         */
        treasuryConversionRate =
          tauxEffectif(convertedAmount, cancellationFee, convertedRate) ??
          treasuryConversionRate;
      }
    } catch {
      treasuryFeeAmount = cancellationFee;
      treasuryFeeCurrency = sourceCurrency;
      treasuryConversionRate = 1;
    }
  }

  return {
    treasuryFeeAmount,
    treasuryFeeCurrency,
    treasuryConversionRate,
  };
}

/**
 * Les champs nécessaires à l'annulation, en un seul endroit : la phase de
 * devis et la phase transactionnelle doivent lire EXACTEMENT le même jeu de
 * champs, sinon la comparaison entre les deux ne veut rien dire.
 */
const CANCEL_SELECT = [
  "+reference",
  "+flow",
  "+provider",
  "+channel",
  "+providerStatus",
  "+providerReference",
  "+mode",

  "+amount",
  "+netAmount",
  "+senderCurrencySymbol",
  "+currencySource",

  "+sender",
  "+receiver",
  "+receiverUserId",
  "+createdBy",
  "+ownerUserId",
  "+userId",
  "+user",

  "+status",
  "+funds",
  "+recipientEmail",

  "+fundsReserved",
  "+fundsCaptured",
  "+reserveReleased",
  "+reserveReleasedAt",
  "+beneficiaryCredited",

  "+cancellationFee",
  "+cancellationFeeType",
  "+cancellationFeePercent",
  "+cancellationFeeId",

  "+treasuryUserId",
  "+treasurySystemType",
  "+treasuryLabel",

  "+cancelledAt",
  "+cancelReason",

  "+metadata",
  "+meta",
];

function loadCancelTarget(transactionId, sessOpts) {
  return Transaction.findById(transactionId)
    .select(CANCEL_SELECT)
    .session(sessOpts?.session || null);
}

function resolveSourceCurrency(tx) {
  return String(tx?.senderCurrencySymbol || tx?.currencySource || "")
    .trim()
    .toUpperCase();
}

/**
 * Toutes les vérifications d'autorisation et d'état, regroupées et PURES.
 *
 * Elles tournent deux fois : une première fois hors transaction, pour rejeter
 * une demande invalide sans avoir ouvert quoi que ce soit ; puis à nouveau
 * DANS la transaction, sur l'état lu sous session — c'est cette seconde
 * exécution qui fait foi. La première n'est qu'une politesse envers le
 * serveur.
 */
function assertCancellable({ req, tx }) {
  assertTransition(tx.status, "cancelled");
  /**
   * ⚠️ MESURE POSÉE APRÈS LA GARDE, JAMAIS AVANT.
   *
   * `assertTransition` LÈVE sur une transition interdite. Compter avant elle
   * enregistrerait des issues qui n'ont jamais eu lieu — une série de
   * supervision qui raconte des transitions refusées est pire qu'une série
   * vide, parce qu'elle a l'air d'une mesure.
   *
   * `observeTransactionDoc` ne lève jamais et retombe sur un objet inerte tant
   * que le registre n'est pas posé.
   */
  getTxMetrics().observeTransactionDoc(tx, "cancelled");


  const userId = getAuthedUserId(req);
  const senderId = String(tx.sender || "");
  const receiverId = String(tx.receiver || "");

  if (isInternalTransfer(tx)) {
    if (userId !== senderId && userId !== receiverId) {
      throw createError(403, "Vous n’êtes pas autorisé à annuler");
    }
  } else if (isOutboundExternalPayout(tx)) {
    if (userId !== senderId) {
      throw createError(403, "Seul l’expéditeur peut annuler cette transaction");
    }
    // Le destinataire a réclamé : le versement est parti, plus d'annulation.
    if (tx.providerStatus === "CLAIMED_BY_RECIPIENT") {
      throw createError(409, "Le destinataire a accepté ce transfert : il est en cours de versement.", {
        code: "ALREADY_CLAIMED",
      });
    }
  } else {
    throw createError(400, `Flow non supporté pour cancel: ${tx.flow}`);
  }

  if (tx.fundsCaptured || tx.beneficiaryCredited) {
    throw createError(409, "Transaction déjà exécutée, annulation impossible");
  }

  const sourceCurrency = resolveSourceCurrency(tx);

  if (!sourceCurrency) {
    throw createError(500, "Devise source introuvable sur la transaction");
  }

  const grossSource = round2(toFloat(tx.amount));
  const netStored = round2(toFloat(tx.netAmount));

  return {
    userId,
    senderId,
    receiverId,
    sourceCurrency,
    grossSource,
    netStored,
    // Seul l'expéditeur paie une annulation ; un refus du destinataire est gratuit.
    cancelledBySender: userId === senderId,
  };
}

/** Frais au-delà du montant réservé ou du net à rembourser : refusé. */
function assertFeeFits({ cancellationFee, grossSource, netStored }) {
  if (cancellationFee > grossSource) {
    throw createError(400, "Frais d’annulation supérieurs au montant réservé");
  }

  if (cancellationFee > netStored && netStored > 0) {
    throw createError(400, "Frais d’annulation supérieurs au net à rembourser");
  }
}

async function cancelController(req, res, next) {
  const session = await startTxSession();

  try {
    const { transactionId, reason = "Annulé" } = req.body || {};

    if (!transactionId) {
      throw createError(400, "transactionId requis pour annuler");
    }

    /**
     * ════════════════════════════════════════════════════════════════════
     * PHASE 1 — DEVIS. AUCUNE ÉCRITURE, AUCUNE TRANSACTION OUVERTE.
     * ════════════════════════════════════════════════════════════════════
     *
     * `resolveTreasuryCreditInCad()` appelle `convertAmount()`, qui interroge
     * le service de taux du backend principal par HTTP — 5 s de délai
     * d'attente, cache mémoire de 10 minutes. Ce n'est donc PAS un appel
     * gratuit : une fois sur N il part sur le réseau.
     *
     * Le laisser à l'intérieur de la transaction, c'est tenir des verrous
     * Mongo pendant qu'on attend un tiers ; et au-delà de
     * `transactionLifetimeLimitSeconds` (60 s par défaut) le serveur tue la
     * transaction sous nos pieds. C'est le même défaut que celui corrigé dans
     * `submitExternalExecution`, à cela près qu'ici l'appel est masqué
     * derrière deux niveaux d'indirection.
     *
     * On le sort donc, comme Stripe et Wise sortent la cotation du taux de la
     * validation du mouvement : le taux est un DEVIS, pris avant, revérifié
     * après. La phase 2 refuse de s'en servir s'il ne correspond plus.
     */
    const preview = await loadCancelTarget(transactionId, null);

    if (!preview) {
      throw createError(404, "Transaction introuvable");
    }

    // Une transaction sandbox s'annule EXACTEMENT comme une réelle : mêmes
    // contrôles, mêmes frais d'annulation — versés à la trésorerie de
    // simulation par `ledgerService` (2026-10-06).
    let quote = null;

    logTransaction({
      userId: getAuthedUserId(req) || null,
      type: "cancel",
      provider: preview.provider || preview.funds || "paynoval",
      amount: toFloat(preview.amount),
      currency: preview.senderCurrencySymbol,
      toEmail: preview.recipientEmail || "",
      details: {
        transactionId: preview._id.toString(),
        reason,
        flow: preview.flow,
        treasurySystemType: FEES_TREASURY_SYSTEM_TYPE,
      },
      flagged: false,
      flagReason: "",
      transactionId: preview._id,
      ip: req.ip,
    }).catch(auditLogLost({ scope: "cancelTransaction", tx: preview }));

    const previewCheck = assertCancellable({ req, tx: preview });

    const fee = await resolveCancelFee({
      tx: preview,
      sourceCurrency: previewCheck.sourceCurrency,
      grossSource: previewCheck.grossSource,
      cancelledBySender: previewCheck.cancelledBySender,
    });
    assertFeeFits({ ...fee, grossSource: previewCheck.grossSource, netStored: previewCheck.netStored });

    /**
     * FERMETURE (règle B.2) : des frais sans trésorerie pour les recevoir
     * étaient silencieusement ABANDONNÉS — l'annulation passait gratuite. On
     * refuse désormais, et on le dit.
     */
    if (fee.cancellationFee > 0 && !resolveFeesTreasuryMeta(preview)?.treasuryUserId) {
      throw createError(503, "Annulation momentanément indisponible : trésorerie des frais non configurée.", {
        code: "FEES_TREASURY_UNAVAILABLE",
      });
    }

    const fx = await resolveTreasuryCreditInCad({
      cancellationFee: fee.cancellationFee,
      sourceCurrency: previewCheck.sourceCurrency,
    });

    quote = {
      sourceCurrency: previewCheck.sourceCurrency,
      cancelledBySender: previewCheck.cancelledBySender,
      ...fee,
      ...fx,
    };

    /**
     * ════════════════════════════════════════════════════════════════════
     * PHASE 2 — UNITÉ DE TRAVAIL. REJOUABLE DE BOUT EN BOUT.
     * ════════════════════════════════════════════════════════════════════
     *
     * Tout ce qui suit est relu sous session et peut être réexécuté
     * intégralement par le pilote si Mongo signale un conflit d'écriture. Rien
     * ici ne sort de la base : pas de réseau, pas de réponse HTTP, pas d'effet
     * de bord non annulable.
     */
    let promotionToRestore = null;

    const body = await runInTransaction(session, async (sess) => {
      const sessOpts = maybeSessionOpts(sess);

      const tx = await loadCancelTarget(transactionId, sessOpts);

      if (!tx) {
        throw createError(404, "Transaction introuvable");
      }

      const { userId, receiverId, sourceCurrency, grossSource, netStored, cancelledBySender } =
        assertCancellable({ req, tx });

      /**
       * Le devis a été calculé hors transaction, sur un état qui a pu changer
       * depuis. S'il ne correspond plus, on refuse plutôt que d'appliquer un
       * taux périmé à un montant qui n'est plus le même. Le client réessaie —
       * et son en-tête `Idempotency-Key` garantit qu'il ne paiera pas deux
       * fois pour autant.
       */
      if (
        !quote ||
        quote.sourceCurrency !== sourceCurrency ||
        quote.cancelledBySender !== cancelledBySender
      ) {
        throw createError(
          409,
          "La transaction a changé pendant l’annulation, veuillez réessayer"
        );
      }

      const {
        cancellationFee,
        cancellationFeeType,
        cancellationFeePercent,
        cancellationFeeId,
        cancellationFeeSource,
        treasuryFeeAmount,
        treasuryFeeCurrency,
        treasuryConversionRate,
      } = quote;
      assertFeeFits({ cancellationFee, grossSource, netStored });

      if (tx.fundsReserved && !tx.reserveReleased) {
        await releaseSenderReserve({
          transaction: tx,
          senderId: tx.sender,
          amount: grossSource,
          currency: sourceCurrency,
          session: sess,
        });

        tx.reserveReleased = true;
        tx.reserveReleasedAt = new Date();
      }

      const treasuryMeta =
        cancellationFee > 0 ? resolveFeesTreasuryMeta(tx) : null;

      let feeChargeResult = null;

      /**
       * ⚠️ `!tx.cancellationFeeCharged` EST INDISPENSABLE.
       *
       * La condition ne portait que sur le montant. Or `cancelled → relaunch →
       * cancelled` est un cycle autorisé par la machine à états, et deux
       * chemins d'annulation coexistent : une seconde annulation reprélevait
       * les frais. En mode dégradé, le débit du portefeuille est déjà validé et
       * non annulable au moment où le grand livre refuse l'écriture — frais
       * prélevés deux fois, grand livre n'en enregistrant qu'un.
       *
       * Même motif que `if (tx.fundsReserved && !tx.reserveReleased)` juste
       * au-dessus. Voir `models/Transaction.js`.
       */
      // Des frais sans trésorerie ne sont plus abandonnés en silence (B.2).
      if (cancellationFee > 0 && !treasuryMeta?.treasuryUserId) {
        throw createError(503, "Annulation momentanément indisponible : trésorerie des frais non configurée.", {
          code: "FEES_TREASURY_UNAVAILABLE",
        });
      }

      if (cancellationFee > 0 && !tx.cancellationFeeCharged) {
        feeChargeResult = await chargeCancellationFee({
          transaction: tx,
          senderId: tx.sender,
          senderCurrency: sourceCurrency,
          feeSourceAmount: cancellationFee,
          treasuryUserId: treasuryMeta.treasuryUserId,
          treasurySystemType: treasuryMeta.treasurySystemType,
          treasuryLabel: treasuryMeta.treasuryLabel,
          treasuryFeeAmount,
          treasuryFeeCurrency,
          conversionRateToTreasury: treasuryConversionRate,
          feeType: cancellationFeeType,
          feePercent: cancellationFeePercent,
          feeId: cancellationFeeId,
          session: sess,
        });

        tx.cancellationFeeCharged = true;
        tx.cancellationFeeChargedAt = new Date();
      }

      tx.status = "cancelled";
      tx.cancelledAt = new Date();
      promotionToRestore = tx.promotion || null;

      if (isInternalTransfer(tx) && userId === receiverId) {
        tx.cancelReason = `Annulé par le destinataire : ${sanitize(reason)}`;
        tx.providerStatus = "CANCELLED_BY_RECEIVER";
      } else {
        tx.cancelReason = `Annulé par l’expéditeur : ${sanitize(reason)}`;
        tx.providerStatus = "CANCELLED_BY_SENDER";
      }

      tx.cancellationFee = cancellationFee;
      tx.cancellationFeeType = cancellationFeeType;
      tx.cancellationFeePercent = cancellationFeePercent;
      tx.cancellationFeeId = cancellationFeeId;

      if (treasuryMeta) {
        tx.treasuryUserId = treasuryMeta.treasuryUserId;
        tx.treasurySystemType = treasuryMeta.treasurySystemType;
        tx.treasuryLabel = treasuryMeta.treasuryLabel;
      } else {
        tx.treasuryUserId = tx.treasuryUserId || null;
        tx.treasurySystemType =
          tx.treasurySystemType || FEES_TREASURY_SYSTEM_TYPE;
        tx.treasuryLabel = tx.treasuryLabel || FEES_TREASURY_LABEL;
      }

      const prevMeta =
        tx.meta && typeof tx.meta === "object" && !Array.isArray(tx.meta)
          ? tx.meta
          : {};

      tx.meta = {
        ...prevMeta,
        cancellationFeeSource,
        cancellationFeeResolvedAt: new Date().toISOString(),
        treasuryFeeAmount,
        treasuryFeeCurrency,
        treasuryConversionRate,
        feesTreasuryDefaultCurrency: FEES_TREASURY_DEFAULT_CURRENCY,
      };

      await tx.save(sessOpts);

      /**
       * Écrit dans l'Outbox SOUS LA MÊME SESSION : si la transaction est
       * annulée, l'événement disparaît avec elle. Aucune notification n'est
       * émise en direct — c'est le worker qui draine l'Outbox après le commit.
       */
      await notifyTransactionEvent(tx, "cancelled", sess, sourceCurrency);

      /**
       * Événement de domaine, sous la même session. Une annulation LIBÈRE DES
       * FONDS RÉSERVÉS : c'est un mouvement d'argent, et la surveillance doit
       * le voir au même titre qu'une initiation — un compte qui initie puis
       * annule en série est un motif à part entière.
       */
      await publishDomainEvent(
        {
          name: "transaction.cancelled.v1",
          aggregateId: String(tx._id),
          occurredAt: new Date(),
          payload: {
            transactionId: String(tx._id),
            reference: tx.reference || "",
            senderId: String(tx.sender || ""),
            amount: Number(grossSource ?? 0),
            currency: String(sourceCurrency || ""),
            reason: String(tx.cancelReason || tx.providerStatus || "CANCELLED"),
            cancelledAt: new Date().toISOString(),
            mode: String(tx.mode || ""),
          },
        },
        sess
      );

      return {
        success: true,
        transactionId: tx._id.toString(),
        reference: tx.reference,
        flow: tx.flow,
        status: tx.status,
        providerStatus: tx.providerStatus,
        reserveReleased: !!tx.reserveReleased,
        releasedAmount: grossSource,
        refundedToSenderAfterFee: round2(grossSource - cancellationFee),
        currency: sourceCurrency,
        cancellationFeeInSenderCurrency: cancellationFee,
        cancellationFeeType,
        cancellationFeePercent,
        cancellationFeeId,
        cancellationFeeSource,
        treasuryFeeCredited: treasuryFeeAmount,
        treasuryFeeCurrency,
        treasuryConversionRate,
        treasuryUserId:
          treasuryMeta?.treasuryUserId || tx.treasuryUserId || null,
        treasurySystemType:
          treasuryMeta?.treasurySystemType ||
          tx.treasurySystemType ||
          FEES_TREASURY_SYSTEM_TYPE,
        treasuryLabel:
          treasuryMeta?.treasuryLabel || tx.treasuryLabel || FEES_TREASURY_LABEL,
        feeChargeResult: feeChargeResult || null,
      };
    });

    /**
     * PHASE 3 — la réponse, une seule fois, après le commit. Tant qu'on n'est
     * pas ici, rien n'a été promis au client.
     */
    await restorePromotion(promotionToRestore);

    return res.json(body);
  } catch (err) {
    await safeAbort(session);
    next(err);
  } finally {
    await safeEndSession(session);
  }
}

/**
 * ══════════════════════════════════════════════════════════════════════════
 * ANNULATION SANS FRAIS, À L'INITIATIVE DU DESTINATAIRE (2026-11-04)
 * ══════════════════════════════════════════════════════════════════════════
 *
 * Appelée par la réclamation (`services/transferClaims`) quand le destinataire
 * d'un versement vers un portefeuille ou une carte REFUSE, après avoir prouvé
 * qu'il possède le numéro. Il n'a pas de compte : pas de `req.user`, d'où cette
 * entrée système. Gratuit (décision de l'utilisateur) : toute la réserve
 * revient à l'expéditeur.
 *
 * Mêmes gardes et mêmes écritures que `cancelController`, moins les frais :
 * transition permise par la machine à états, réserve libérée une seule fois
 * (`reserveReleased`), notification et événement de domaine sous la même
 * session, promotion restituée après le commit.
 */
async function cancelWithoutFee({ transactionId, reason }) {
  const session = await startTxSession();
  let promotionToRestore = null;

  try {
    const out = await runInTransaction(session, async (sess) => {
      const sessOpts = maybeSessionOpts(sess);
      const tx = await loadCancelTarget(transactionId, sessOpts);
      if (!tx) throw createError(404, "Transaction introuvable");

      if (!isOutboundExternalPayout(tx)) {
        throw createError(400, `Flow non supporté pour ce refus : ${tx.flow}`);
      }
      assertTransition(tx.status, "cancelled");

      if (tx.fundsCaptured || tx.beneficiaryCredited) {
        throw createError(409, "Transaction déjà exécutée, annulation impossible");
      }

      const sourceCurrency = resolveSourceCurrency(tx);
      if (!sourceCurrency) throw createError(500, "Devise source introuvable sur la transaction");
      const grossSource = round2(toFloat(tx.amount));

      if (tx.fundsReserved && !tx.reserveReleased) {
        await releaseSenderReserve({
          transaction: tx,
          senderId: tx.sender,
          amount: grossSource,
          currency: sourceCurrency,
          session: sess,
        });
        tx.reserveReleased = true;
        tx.reserveReleasedAt = new Date();
      }

      tx.status = "cancelled";
      tx.cancelledAt = new Date();
      tx.cancelReason = sanitize(reason || "Refusé par le destinataire");
      tx.providerStatus = "REFUSED_BY_RECIPIENT";
      tx.cancellationFee = 0;
      promotionToRestore = tx.promotion || null;

      await tx.save(sessOpts);
      await notifyTransactionEvent(tx, "cancelled", sess, sourceCurrency);
      await publishDomainEvent(
        {
          name: "transaction.cancelled.v1",
          aggregateId: String(tx._id),
          occurredAt: new Date(),
          payload: {
            transactionId: String(tx._id),
            reference: tx.reference || "",
            senderId: String(tx.sender || ""),
            amount: Number(grossSource ?? 0),
            currency: String(sourceCurrency || ""),
            reason: "REFUSED_BY_RECIPIENT",
            cancelledAt: new Date().toISOString(),
            mode: String(tx.mode || ""),
          },
        },
        sess
      );

      return { transactionId: String(tx._id), status: tx.status, releasedAmount: grossSource, currency: sourceCurrency };
    });

    await restorePromotion(promotionToRestore);
    return out;
  } catch (err) {
    await safeAbort(session);
    throw err;
  } finally {
    await safeEndSession(session);
  }
}

module.exports = { cancelController, cancelWithoutFee, resolveCancelFee, assertCancellable };
