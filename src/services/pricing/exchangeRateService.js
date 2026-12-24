"use strict";

/**
 * ============================================================================
 * TAUX DE CHANGE — DÉPLACÉ DEPUIS L'API GATEWAY LE 2026-09-10
 * ============================================================================
 *
 * ── Pourquoi ce fichier a changé de dépôt ───────────────────────────────────
 *
 * Le domaine des prix vivait dans la passerelle, et Tx-Core — le moteur
 * d'argent — lui demandait ses devis EN HTTP
 * (`services/transactions/shared/pricing.js` → GATEWAY_URL + /pricing/quote).
 *
 * La dépendance remontait donc du cœur vers le bord. Tx-Core l'annonçait
 * lui-même au démarrage : « GATEWAY_URL absente ⇒ toute transaction nécessitant
 * un devis échouera en 503 ». Une panne de la passerelle arrêtait les virements
 * **depuis l'intérieur du moteur**, et la passerelle ne pouvait plus être
 * déployée ni redémarrée seule.
 *
 * Stripe, PayPal et Adyen tiennent la même règle : les dépendances DESCENDENT.
 * Le bord route et authentifie ; il ne possède aucun domaine et ne détient
 * aucune base. Le devis est désormais un appel de fonction dans le processus
 * qui en a besoin.
 *
 * ── Résolution PARESSEUSE du modèle ─────────────────────────────────────────
 *
 * Le fichier d'origine faisait son `require` de modèle au chargement, ce qui
 * fonctionnait parce que la passerelle liait ses modèles à la connexion
 * Mongoose GLOBALE, déjà ouverte. Tx-Core ouvre des connexions NOMMÉES, et
 * aucune n'existe au moment où ce module est requis.
 *
 * Le modèle est donc résolu à l'APPEL, par `getPricingModel`, qui LÈVE une
 * erreur nommée si la base n'est pas là. Un `require` au chargement aurait
 * échoué au démarrage ; un accès optionnel aurait rendu `undefined`, puis un
 * devis vide, puis un prix de zéro (règle B.2).
 */
const axios = require("axios");
const { LRUCache } = require("lru-cache");

const { getPricingModel } = require("../../config/db");

/** Résolu à l'appel : la connexion n'existe pas au chargement du module. */
const modeleExchangeRate = () => getPricingModel("ExchangeRate");
const { normalizeCurrency } = require("../../utils/currency");

/* =========================================================
 * Config
 * ========================================================= */

function normalizeBase(raw) {
  const base = String(raw || "").trim().replace(/\/+$/, "");
  return base || "";
}

const FX_API_BASE_URL = normalizeBase(
  process.env.FX_API_BASE_URL || "https://open.er-api.com/v6"
);

const FX_API_BASE_WITH_KEY = normalizeBase(
  process.env.FX_API_BASE_WITH_KEY || "https://v6.exchangerate-api.com/v6"
);

const FX_API_KEY = String(
  process.env.FX_API_KEY || process.env.EXCHANGE_RATE_API_KEY || ""
).trim();

const FX_CROSS = String(process.env.FX_CROSS || "USD").trim().toUpperCase();

const FX_CACHE_TTL_MS = Number(process.env.FX_CACHE_TTL_MS || 10 * 60 * 1000);
const FX_FAIL_COOLDOWN_MS = Number(
  process.env.FX_FAIL_COOLDOWN_MS || 10 * 60 * 1000
);
const FX_DB_SNAPSHOT_MAX_AGE_MS = Number(
  process.env.FX_DB_SNAPSHOT_MAX_AGE_MS || 24 * 60 * 60 * 1000
);

const PEG_XOF_PER_EUR = Number(process.env.PEG_XOF_PER_EUR || 655.957);

/**
 * Âge maximal d'un taux « live » accepté pour tarifer. 24 h par défaut, parce
 * que c'est la cadence de publication du fournisseur gratuit branché par défaut.
 * Descendre ce seuil exige un fournisseur qui publie plus souvent — sinon toute
 * cotation échouerait, ce qui est le comportement voulu mais doit être choisi.
 */
const FX_LIVE_MAX_AGE_MS = Number(
  process.env.FX_LIVE_MAX_AGE_MS || 24 * 60 * 60 * 1000
);

/**
 * Quel fournisseur de taux est RÉELLEMENT branché, et avec quelle cadence.
 *
 * Règle B.6 : un service qui démarre sans son fournisseur payant doit
 * l'annoncer AVEC sa conséquence. Sans clé, PayNoval tarife sur une source
 * gratuite, sans engagement de disponibilité, publiée une fois par jour.
 */
function fournisseurConfigure() {
  const avecCle = Boolean(FX_API_KEY && FX_API_KEY !== "REPLACE_ME");

  return {
    avecCle,
    nom: avecCle ? "exchangerate-api" : "open.er-api",
    cadence: avecCle ? "intrajournalière" : "quotidienne",
    consequence: avecCle
      ? null
      : "aucun engagement de disponibilité, publication quotidienne : " +
        "un taux peut avoir jusqu'à 24 h au moment où il tarife",
  };
}

/** Âge d'un taux en millisecondes, ou `null` si la date est illisible. */
function ageDuTaux(asOfDate) {
  if (!asOfDate) return null;

  const horodatage =
    typeof asOfDate === "number"
      ? asOfDate * (String(asOfDate).length <= 10 ? 1000 : 1)
      : new Date(asOfDate).getTime();

  if (!Number.isFinite(horodatage)) return null;

  const age = Date.now() - horodatage;

  /**
   * Une date FUTURE n'est pas un taux frais : c'est une horloge fausse ou une
   * date d'expiration prise pour une date d'émission. On rend 0 plutôt que de
   * laisser un âge négatif passer tous les contrôles.
   */
  return age < 0 ? 0 : age;
}

const pairCache = new LRUCache({ max: 2000, ttl: FX_CACHE_TTL_MS });
const failCache = new LRUCache({ max: 2000, ttl: FX_FAIL_COOLDOWN_MS });

/* =========================================================
 * Helpers
 * ========================================================= */

function normCcy(input) {
  const n = normalizeCurrency ? normalizeCurrency(input) : input;
  if (!n) return "";
  return String(n).trim().toUpperCase();
}

function safeNum(v, fallback = null) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function buildCacheKey(prefix, from, to) {
  return `${prefix}:${from}_${to}`;
}

function setCooldown(key, err, provider) {
  const status = err?.response?.status || null;
  const retryAfter = Number(err?.response?.headers?.["retry-after"]);
  const cdMs =
    Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : FX_FAIL_COOLDOWN_MS;

  const payload = {
    provider: provider || "unknown",
    status,
    message: err?.message || "fx_provider_error",
    retryAfterSec: Math.ceil(cdMs / 1000),
    nextTryAt: Date.now() + cdMs,
  };

  failCache.set(key, payload);
  return payload;
}

function getCooldown(key) {
  const v = failCache.get(key);
  if (!v) return null;
  if (Date.now() < v.nextTryAt) return v;
  failCache.delete(key);
  return null;
}

function pegRate(fromCur, toCur) {
  if (!Number.isFinite(PEG_XOF_PER_EUR) || PEG_XOF_PER_EUR <= 0) return null;

  if (fromCur === "XOF" && toCur === "EUR") return 1 / PEG_XOF_PER_EUR;
  if (fromCur === "EUR" && toCur === "XOF") return PEG_XOF_PER_EUR;

  return null;
}

/* =========================================================
 * DB custom / snapshots
 * ========================================================= */

async function getCustomActiveRate(fromCur, toCur) {
  const doc = await modeleExchangeRate().findOne({
    from: fromCur,
    to: toCur,
    active: true,
  }).lean();

  if (!doc || !Number.isFinite(Number(doc.rate)) || Number(doc.rate) <= 0) {
    return null;
  }

  return {
    rate: Number(doc.rate),
    source: "db-custom",
    stale: false,
    provider: doc.provider || null,
    asOfDate: doc.asOfDate || null,
    id: String(doc._id),
  };
}

async function getSnapshotFromDb(fromCur, toCur) {
  const doc = await modeleExchangeRate().findOne({
    from: fromCur,
    to: toCur,
    active: false,
  })
    .sort({ updatedAt: -1, createdAt: -1 })
    .lean();

  if (!doc || !Number.isFinite(Number(doc.rate)) || Number(doc.rate) <= 0) {
    return null;
  }

  return doc;
}

/**
 * ⚠️ LA FRAÎCHEUR D'UN INSTANTANÉ SE MESURE À LA PUBLICATION DU TAUX.
 *
 * Jusqu'au 2026-09-16, ce contrôle lisait `updatedAt` — la date à laquelle
 * PayNoval a ENREGISTRÉ le taux, pas celle où le fournisseur l'a PUBLIÉ. Un
 * taux déjà vieux de 23 h au moment de l'enregistrement restait « frais » 24 h
 * de plus : la borne de 24 h valait 48 h dans les faits, précisément quand le
 * fournisseur est en panne.
 *
 * On mesure donc `asOfDate`, et le seuil est le plus strict des deux bornes
 * (instantané, taux vivant). Un instantané sans date de publication n'a pas
 * d'âge connu : il n'est pas retenu (règle B.2).
 */
function isSnapshotFreshEnough(doc) {
  const age = ageDuTaux(doc?.asOfDate);
  if (age === null) return false;
  return age <= Math.min(FX_DB_SNAPSHOT_MAX_AGE_MS, FX_LIVE_MAX_AGE_MS);
}

async function saveSnapshotToDb(fromCur, toCur, payload) {
  try {
    const rate = Number(payload?.rate);
    if (!Number.isFinite(rate) || rate <= 0) return;


    await modeleExchangeRate().updateOne(
      { from: fromCur, to: toCur, active: false },
      {
        $set: {
          rate,
          active: false,
          updatedBy: "snapshot",
          source: payload?.source || "live-market",
          provider: payload?.provider || null,
          asOfDate: payload?.asOfDate ? new Date(payload.asOfDate) : null,
          stale: !!payload?.stale,
          updatedAt: new Date(),
        },
        $setOnInsert: {
          createdAt: new Date(),
        },
      },
      { upsert: true }
    );
  } catch (err) {
    /**
     * ⚠️ ON NE SE TAIT PAS (règle B.1).
     *
     * Ce bloc était un `catch {}` muet. L'instantané en base est le FILET qui
     * sert quand le fournisseur de taux tombe : s'il ne se remplit jamais —
     * droits d'écriture manquants, base en lecture seule, schéma divergent —
     * personne ne l'apprend, et on le découvre le jour de la panne, c'est-à-dire
     * au moment où il est le seul recours.
     *
     * L'échec n'interrompt toujours pas la cotation : le taux vient d'être
     * obtenu, il est bon. Mais il est désormais AUDIBLE.
     */
    console.warn(
      `⚠️ [FX] instantané non enregistré pour ${fromCur}→${toCur} — ` +
        `CONSÉQUENCE : aucun repli en base si le fournisseur tombe. ` +
        `Cause : ${err?.message || err}`
    );
  }
}

/* =========================================================
 * External live market
 * ========================================================= */

async function fetchLiveCrossRatesFromProvider() {
  // 1) Provider avec clé
  if (FX_API_KEY && FX_API_KEY !== "REPLACE_ME") {
    const url = `${FX_API_BASE_WITH_KEY}/${encodeURIComponent(
      FX_API_KEY
    )}/latest/${encodeURIComponent(FX_CROSS)}`;

    try {
      const { data } = await axios.get(url, { timeout: 15000 });
      const rates = data?.conversion_rates || null;

      if (
        data &&
        data.result === "success" &&
        rates &&
        typeof rates === "object"
      ) {
        return {
          base: String(data.base_code || FX_CROSS).toUpperCase(),
          rates,
          provider: "exchangerate-api",
          source: "live-market",
          /**
           * La date de PUBLICATION, et elle seule. `time_next_update_utc` (une
           * date FUTURE, que `ageDuTaux` ramène à un âge nul) et l'heure
           * courante faisaient passer pour frais un taux d'âge inconnu.
           */
          asOfDate: data.time_last_update_utc || null,
        };
      }
    } catch (err) {
      const status = err?.response?.status;
      const errType = err?.response?.data?.["error-type"];
      if (!(status === 429 || errType === "quota-reached")) {
        // continue fallback
      }
    }
  }

  // 2) Provider sans clé
  const url2 = `${FX_API_BASE_URL}/latest/${encodeURIComponent(FX_CROSS)}`;
  const { data: data2 } = await axios.get(url2, { timeout: 15000 });

  const rates2 = data2?.rates || data2?.conversion_rates || null;
  if (!rates2 || typeof rates2 !== "object") {
    const e = new Error("Aucune table de taux live disponible");
    e.response = { status: 502, data: data2 };
    throw e;
  }

  return {
    base: String(data2.base_code || data2.base || FX_CROSS).toUpperCase(),
    rates: rates2,
    provider: "open.er-api",
    source: "live-market",
    asOfDate: data2.time_last_update_utc || data2.time_last_update_unix || null,
  };
}

/**
 * ============================================================================
 * UNE TABLE DE TAUX PAR PÉRIODE — PAS UN APPEL FOURNISSEUR PAR PAIRE
 * ============================================================================
 *
 * ── Le défaut fermé le 2026-09-16 ───────────────────────────────────────────
 *
 * Le cache était indexé par PAIRE, mais chaque paire absente retéléchargeait la
 * TABLE entière du fournisseur (toutes les devises contre USD). Or
 * `/exchange-rates/rate` est public : faire défiler les paires suffisait à
 * enchaîner les appels fournisseur, jusqu'à épuiser le quota. Le fournisseur
 * répond alors 429, le service passe en refroidissement — et ce sont les DEVIS
 * DES VRAIES TRANSACTIONS qui échouent. Une lecture publique pouvait couper le
 * chemin de l'argent.
 *
 * La table est désormais mise en cache elle-même (`FX_CACHE_TTL_MS`), et les
 * demandes simultanées partagent le même appel en vol : au plus un appel
 * fournisseur par période, quel que soit le nombre de paires demandées. Un
 * échec n'est pas mis en cache (le refroidissement par paire s'en charge). La
 * fraîcheur reste contrôlée sur la date de PUBLICATION de la table, à chaque
 * paire (`FX_LIVE_MAX_AGE_MS`).
 */
function creerCacheDeTable({ fetcher, ttlMs, now = () => Date.now() }) {
  let table = null;
  let obtenueA = 0;
  let enVol = null;

  return async function lireTable() {
    if (table && now() - obtenueA < ttlMs) return table;
    if (enVol) return enVol;

    enVol = (async () => {
      try {
        const fraiche = await fetcher();
        table = fraiche;
        obtenueA = now();
        return fraiche;
      } finally {
        enVol = null;
      }
    })();

    return enVol;
  };
}

const fetchLiveCrossRates = creerCacheDeTable({
  fetcher: () => fetchLiveCrossRatesFromProvider(),
  ttlMs: FX_CACHE_TTL_MS,
});

function computeCrossRateFromTable(fromCur, toCur, crossTable) {
  const rates = crossTable?.rates || null;
  if (!rates) return null;

  const rFrom = safeNum(rates[fromCur], null);
  const rTo = safeNum(rates[toCur], null);

  if (!Number.isFinite(rFrom) || rFrom <= 0) return null;
  if (!Number.isFinite(rTo) || rTo <= 0) return null;

  return rTo / rFrom;
}

const FX_MAX_JUMP = Math.max(0.01, Number(process.env.FX_MAX_JUMP_PERCENT || 15) / 100);
const FX_JUMP_REFERENCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PEG_TOLERANCE = 0.02;

/**
 * Taux ABERRANT ⇒ refus (2026-12-24). PUR.
 *
 * Le fournisseur était cru sur parole : une table erronée (virgule déplacée,
 * paire inversée) tarifait aussitôt des envois réels. Deux repères : la parité
 * fixe euro / franc CFA, et le dernier taux connu de moins de sept jours. Wise
 * et Revolut suspendent de même une paire qui saute, et la rouvrent à la main —
 * ici, en posant un taux actif dans l'administration, qui passe avant celui-ci.
 *
 * @returns {string|null} le motif du refus, ou `null`
 */
function implausibleRate({ rate, peg = null, reference = null, referenceAt = null, now = Date.now() }) {
  const gap = (base) => Math.abs(rate / base - 1);

  if (Number.isFinite(peg) && peg > 0) {
    return gap(peg) > PEG_TOLERANCE ? `écart de ${(gap(peg) * 100).toFixed(1)} % avec la parité fixe` : null;
  }

  const base = Number(reference);
  const at = new Date(referenceAt || 0).getTime();
  if (!Number.isFinite(base) || base <= 0 || !(now - at <= FX_JUMP_REFERENCE_MAX_AGE_MS)) return null;

  return gap(base) > FX_MAX_JUMP ? `saut de ${(gap(base) * 100).toFixed(1)} % depuis le dernier taux connu` : null;
}

async function fetchLiveRate(fromCur, toCur) {
  if (fromCur === toCur) {
    return {
      rate: 1,
      source: "same",
      provider: "same",
      stale: false,
      asOfDate: new Date().toISOString(),
    };
  }

  const pairKey = buildCacheKey("live", fromCur, toCur);
  const cached = pairCache.get(pairKey);
  if (cached) return cached;

  const blocked = getCooldown(pairKey);
  if (blocked) {
    const snap = await getSnapshotFromDb(fromCur, toCur);
    if (snap && isSnapshotFreshEnough(snap)) {
      const out = {
        rate: Number(snap.rate),
        source: snap.source || "db-snapshot",
        provider: snap.provider || "snapshot",
        stale: true,
        asOfDate: snap.asOfDate || null,
        warning: "provider_cooldown_snapshot_fallback",
        retryAfterSec: blocked.retryAfterSec,
      };
      pairCache.set(pairKey, out);
      return out;
    }

    const peg = pegRate(fromCur, toCur);
    if (Number.isFinite(peg) && peg > 0) {
      const out = {
        rate: peg,
        source: "peg-xof-eur",
        provider: "peg",
        stale: true,
        asOfDate: new Date().toISOString(),
      };
      pairCache.set(pairKey, out);
      return out;
    }

    const e = new Error(`FX cooldown (${blocked.retryAfterSec}s)`);
    e.status = 503;
    e.cooldown = blocked;
    throw e;
  }

  try {
    const crossTable = await fetchLiveCrossRates();
    const rate = computeCrossRateFromTable(fromCur, toCur, crossTable);

    if (!Number.isFinite(rate) || rate <= 0) {
      const e = new Error(`Paire non supportée: ${fromCur}/${toCur}`);
      e.status = 404;
      throw e;
    }

    const asOfDate = crossTable.asOfDate || null;

    /**
     * ⚠️ LA FRAÎCHEUR SE CONTRÔLE AUSSI À LA SOURCE, PAS SEULEMENT AU REPLI.
     *
     * Le repli en base était borné (24 h) ; le taux « live », lui, ne l'était
     * pas. Or « live » ne veut pas dire « frais » : le fournisseur gratuit
     * utilisé par défaut (`open.er-api.com`) ne publie qu'UNE FOIS PAR JOUR, et
     * sa table porte sa propre date. Un taux de la veille entrait donc dans une
     * tarification exactement comme un taux de la minute, sans que rien ne le
     * distingue.
     *
     * Un taux périmé ARRÊTE la cotation (règle B.2) : on retombe sur l'ancrage
     * s'il existe, sinon on refuse. Le seuil est généreux par défaut, parce que
     * l'abaisser suppose un fournisseur qui publie plus souvent — c'est une
     * décision d'exploitation, pas un réglage de code.
     */
    const age = ageDuTaux(asOfDate);

    if (age === null) {
      const e = new Error(
        `Taux ${fromCur}→${toCur} sans date de publication lisible : son âge est ` +
          "inconnu, aucun taux n'est appliqué."
      );
      e.status = 503;
      e.code = "FX_RATE_UNDATED";
      throw e;
    }

    if (age > FX_LIVE_MAX_AGE_MS) {
      const e = new Error(
        `Taux ${fromCur}→${toCur} trop ancien : ${Math.round(age / 3600000)} h ` +
          `(maximum ${Math.round(FX_LIVE_MAX_AGE_MS / 3600000)} h). ` +
          "Aucun taux n'est appliqué."
      );
      e.status = 503;
      e.code = "FX_RATE_STALE";
      throw e;
    }

    const previous = await getSnapshotFromDb(fromCur, toCur);
    const refus = implausibleRate({
      rate,
      peg: pegRate(fromCur, toCur),
      reference: previous?.rate,
      referenceAt: previous?.updatedAt,
    });
    if (refus) {
      console.error(
        `❌ [FX] taux ${fromCur}→${toCur} ÉCARTÉ : ${refus} (${rate}). CONSÉQUENCE : ` +
          "le dernier taux sûr de moins de 24 h sert, sinon les devis de cette paire sont refusés."
      );
      const e = new Error(`Taux ${fromCur}→${toCur} invraisemblable : aucun taux n'est appliqué.`);
      e.status = 503;
      e.code = "FX_RATE_ABERRANT";
      throw e;
    }

    const out = {
      rate,
      source: crossTable.source || "live-market",
      provider: crossTable.provider || "market",
      stale: false,
      asOfDate,
      ageMs: age,
    };

    pairCache.set(pairKey, out);
    await saveSnapshotToDb(fromCur, toCur, out);
    return out;
  } catch (err) {
    const status = err?.response?.status || err?.status || null;
    if (status === 429 || status >= 500) {
      setCooldown(pairKey, err, "live-provider");
    }

    /**
     * ⚠️ `isSnapshotFreshEnough` — LE CONTRÔLE QUI MANQUAIT ICI.
     *
     * La branche de refroidissement, plus haut, vérifie bien la fraîcheur de
     * l'instantané avant de l'appliquer. Celle-ci — le repli sur ERREUR du
     * fournisseur — ne la vérifiait pas : `if (snap)` suffisait.
     *
     * Conséquence : quand le fournisseur tombe, un taux d'âge NON BORNÉ était
     * appliqué à une tarification. Un taux vieux de trois semaines s'applique
     * exactement comme un taux frais — `stale: true` le signale, mais rien ne
     * refuse. C'est la forme que la règle B.2 interdit sur une frontière de
     * change : une donnée financière périmée doit ARRÊTER l'opération, pas la
     * teinter d'un drapeau que personne ne lit.
     *
     * Et c'est le pire moment pour être laxiste : le fournisseur est en panne,
     * donc l'instantané est déjà, par construction, le plus vieux qu'il puisse
     * être.
     *
     * Un instantané périmé n'est plus retenu : on retombe sur l'ancrage
     * (`pegRate`) juste en dessous, puis sur l'échec — dans cet ordre.
     */
    const snap = await getSnapshotFromDb(fromCur, toCur);
    if (snap && isSnapshotFreshEnough(snap)) {
      const out = {
        rate: Number(snap.rate),
        source: snap.source || "db-snapshot",
        provider: snap.provider || "snapshot",
        stale: true,
        asOfDate: snap.asOfDate || null,
        warning: "snapshot_fallback_used",
      };
      pairCache.set(pairKey, out);
      return out;
    }

    const peg = pegRate(fromCur, toCur);
    if (Number.isFinite(peg) && peg > 0) {
      const out = {
        rate: peg,
        source: "peg-xof-eur",
        provider: "peg",
        stale: true,
        asOfDate: new Date().toISOString(),
      };
      pairCache.set(pairKey, out);
      return out;
    }

    const e = new Error("Taux de change live indisponible");
    e.status = err?.status || 503;
    e.debug = {
      fromCur,
      toCur,
      providerStatus: err?.response?.status || null,
      providerMessage: err?.message || String(err),
    };
    throw e;
  }
}

/* =========================================================
 * Public service API
 * ========================================================= */

/**
 * ✅ Par défaut = marché réel
 * Donc ton pricing et ton admin peuvent utiliser ça
 */
async function getExchangeRate(from, to, opts = {}) {
  const fromCur = normCcy(from);
  const toCur = normCcy(to);

  /**
   * ⚠️ ÉCHEC EN FERMETURE — CE BLOC RENDAIT `rate: 1`.
   *
   * Une devise illisible produisait un taux de change de **1 pour 1**. Sur une
   * frontière de change, c'est la pire valeur de repli imaginable : elle est
   * plausible (beaucoup de paires valent à peu près 1), elle ne lève aucune
   * alerte, et elle convertit un montant en le laissant tel quel. Une
   * tarification en sortait avec un prix faux et l'air parfaitement normal.
   *
   * `source: "invalid"` était censé le dire — mais aucun appelant ne lit ce
   * champ : `pricingController.getMarketRateDirect` ne regarde que `out.rate`,
   * et 1 est un nombre fini parfaitement acceptable.
   *
   * La règle B.2 est explicite : une donnée financière illisible ARRÊTE
   * l'opération avec une erreur explicite ; elle ne prend jamais de valeur par
   * défaut. On lève donc, avec un code nommé pour que l'appelant sache quoi
   * répondre.
   */
  /**
   * ⚠️ ON VALIDE LA FORME, ON NE FAIT PAS CONFIANCE AU NORMALISATEUR.
   *
   * Ce contrôle testait seulement « la normalisation a-t-elle rendu quelque
   * chose ». Il tenait parce que le normalisateur de l'API Gateway retirait les
   * caractères non alphabétiques : `"??"` en ressortait vide, donc refusé.
   *
   * Celui de Tx-Core rend `"??"` tel quel. Au déplacement du service
   * (2026-09-10), le garde a donc cessé de mordre sur les codes illisibles —
   * une régression silencieuse d'un contrôle de fermeture, attrapée par
   * `test/fx/failClosed.test.js`, qui a suivi le service.
   *
   * Le correctif ne consiste PAS à emmener une quatrième normalisation de
   * devise dans ce dépôt — il en compte déjà trois qui ont divergé par le
   * passé, et c'est documenté en tête de `utils/currency.js`. Il consiste à
   * vérifier ici ce que le service exige réellement : un code ISO, trois ou
   * quatre LETTRES. C'est plus strict que les deux normalisateurs, et cela ne
   * dépend plus de celui qui est branché.
   */
  const CODE_ISO = /^[A-Z]{3,4}$/;

  if (!CODE_ISO.test(String(fromCur)) || !CODE_ISO.test(String(toCur))) {
    const err = new Error(
      `Devise illisible pour la conversion : from="${from}" to="${to}". ` +
        "Aucun taux n'est appliqué — un repli à 1 pour 1 produirait un prix faux " +
        "sans que rien ne le signale."
    );
    err.code = "FX_INVALID_CURRENCY";
    err.status = 400;
    throw err;
  }

  const mode = String(opts.mode || "live").trim().toLowerCase();

  if (mode === "effective") {
    const custom = await getCustomActiveRate(fromCur, toCur);
    if (custom) return custom;
  }

  return fetchLiveRate(fromCur, toCur);
}

/**
 * ✅ Variante explicite si un autre module veut vraiment le custom actif d’abord
 */
async function getEffectiveExchangeRate(from, to, opts = {}) {
  return getExchangeRate(from, to, { ...opts, mode: "effective" });
}

/**
 * ✅ Liste des devises supportées par le marché réel
 */
async function getSupportedCurrencies() {
  const cacheKey = "supported-currencies";
  const cached = pairCache.get(cacheKey);
  if (cached) return cached;

  const crossTable = await fetchLiveCrossRates();
  const codes = Object.keys(crossTable?.rates || {})
    .map((x) => normCcy(x))
    .filter(Boolean);

  const all = Array.from(new Set([crossTable.base, ...codes])).sort();

  const out = {
    base: crossTable.base,
    currencies: all,
    source: crossTable.source || "live-market",
    provider: crossTable.provider || "market",
    asOfDate: crossTable.asOfDate || new Date().toISOString(),
  };

  pairCache.set(cacheKey, out, { ttl: FX_CACHE_TTL_MS });
  return out;
}

module.exports = {
  implausibleRate,
  getExchangeRate,
  getEffectiveExchangeRate,
  getSupportedCurrencies,

  /**
   * Exposés pour les tests et pour l'annonce de démarrage : un seuil de
   * fraîcheur qu'aucun test ne peut atteindre est un seuil que personne ne
   * vérifie (règle B.5).
   */
  ageDuTaux,
  isSnapshotFreshEnough,
  creerCacheDeTable,
  FX_LIVE_MAX_AGE_MS,
  FX_DB_SNAPSHOT_MAX_AGE_MS,
  fournisseurConfigure,
};