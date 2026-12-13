"use strict";

const createError = require("http-errors");

const runtime = require("../services/transactions/shared/runtime");

const {
  TX_ELIGIBILITY_USER_SELECT,
  assertUserCanTransact,
  buildEligibilitySnapshot,
  mergeEligibilityMetadata,
} = require("../services/transactions/shared/transactionEligibility");

const { ACCOUNT_MODES, resolveUserMode } = require("../utils/accountMode");

/**
 * --------------------------------------------------------------------------
 * TX-Core — Middleware d’éligibilité transactionnelle
 * --------------------------------------------------------------------------
 *
 * Rôle :
 * - dernière barrière côté tx-core
 * - recharge TOUJOURS le profil frais depuis users-main
 * - réhydrate req.user avec le profil frais pour les middlewares suivants
 * - refuse initiate/confirm si :
 *   - email non vérifié
 *   - téléphone non vérifié
 *   - KYC non validé (V1 : un seul type de compte, le KYC vaut pour tous)
 *   - compte bloqué / gelé / suspendu / supprimé
 *
 * Important :
 * - à utiliser sur /initiate et /confirm
 * - identité : celle que `protect` a posée, JAMAIS lue dans le corps
 *   (`userId`, `senderEmail`…), et rôle jamais rehaussé (2026-12-13)
 * - ne pas utiliser sur /cancel, refund, auto-cancel, webhooks
 *
 * Variante sans écriture (2026-12-13) : `requireVerifiedAccount`
 * - MÊME règle (`assertUserCanTransact`), MÊMES codes et MÊME corps de refus
 *   (428 EMAIL_NOT_VERIFIED / PHONE_NOT_VERIFIED / KYC_REQUIRED, 403
 *   ACCOUNT_BLOCKED / ACCOUNT_PENDING / SYSTEM_ACCOUNT_NOT_ALLOWED) : l'app
 *   les traite comme pour un envoi ;
 * - `req.body` reste INTACT (aucune métadonnée d'éligibilité recopiée).
 * Utilisée par la consultation du nom du titulaire d'un numéro
 * (`routes/payoutRecipientsRoutes.js`), réservée aux comptes vérifiés.
 * --------------------------------------------------------------------------
 */

const SANDBOX_SELECT_FIELDS = [
  "mode",
  "sandboxGroupId",
  "isSandbox",
  "isReviewerAccount",
  "sandboxReason",
  "sandboxCreatedAt",
  "sandboxDisabledAt",
  "sandboxExpiresAt",
  "currency",
  "currencyCode",
  "defaultCurrency",
  "country",
  "countryCode",
];

function cleanString(value) {
  return String(value ?? "").trim();
}

/**
 * L'IDENTITÉ VIENT DU SEUL PRINCIPAL AUTHENTIFIÉ (2026-12-13).
 *
 * Constaté : à défaut d'utilisateur posé par `protect` (appel avec le seul
 * jeton de service), ce garde lisait l'identifiant ou l'e-mail dans le CORPS
 * (`userId`, `senderEmail`, `meta.*`), chargeait ce compte et le posait sur
 * `req.user` — avec son rôle réel. Un porteur du jeton de service pouvait
 * ainsi agir au nom de n'importe quel compte : le « député confus » que
 * `protect` avait fermé, rouvert ici. Une identité ne se lit jamais dans un
 * corps de requête (OWASP API1 / API3) : seul `req.user`, établi par
 * `protect`, compte. Et l'e-mail ne sert plus à « retrouver » un autre compte.
 */
function getRequesterId(req) {
  return cleanString(req.user?._id || req.user?.id || req.user?.userId || "");
}

function ensurePlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function getLogger() {
  return runtime.logger || console;
}

function uniqueWords(value) {
  return Array.from(
    new Set(
      String(value || "")
        .split(/\s+/)
        .map((v) => v.trim())
        .filter(Boolean)
    )
  ).join(" ");
}

function getUserSelectString() {
  const base = Array.isArray(TX_ELIGIBILITY_USER_SELECT)
    ? TX_ELIGIBILITY_USER_SELECT.join(" ")
    : String(TX_ELIGIBILITY_USER_SELECT || "").trim();

  return uniqueWords(`${base} ${SANDBOX_SELECT_FIELDS.join(" ")}`);
}

/**
 * Drapeaux de simulation DÉRIVÉS DU MODE (2026-10-06) — `utils/accountMode.js`.
 *
 * ⚠️ L'ancienne version rendait `isSandbox: false` pour un compte de revue
 * DÉSACTIVÉ (`sandboxDisabledAt`) : un compte de démonstration désactivé
 * redevenait un compte réel, éligible aux vrais prestataires. Le mode est
 * désormais immuable ; la désactivation BLOQUE le compte, elle ne le change
 * pas de monde.
 */
function resolveSandboxFlags(user = {}) {
  const mode = resolveUserMode(user);

  return {
    mode,
    isSandbox: mode === ACCOUNT_MODES.SANDBOX,
    isReviewerAccount: user?.isReviewerAccount === true,
    sandboxReason: user?.sandboxReason || null,
    sandboxCreatedAt: user?.sandboxCreatedAt || null,
    sandboxDisabledAt: user?.sandboxDisabledAt || null,
  };
}

function buildResponseError(err) {
  const status = err.status || err.statusCode || 403;

  return {
    status,
    body: {
      success: false,
      code: err.code || "TRANSACTION_ELIGIBILITY_FAILED",
      error:
        err.message ||
        "Votre profil ne permet pas encore d’effectuer cette transaction.",
      message:
        err.message ||
        "Votre profil ne permet pas encore d’effectuer cette transaction.",
      details: Array.isArray(err.details) ? err.details : [],
      requiresVerification: err.requiresVerification === true,
    },
  };
}

/**
 * Indicateurs de diagnostic SEULEMENT (2026-12-13, règle B.4) : ce journal,
 * écrit à chaque contrôle d'éligibilité (initiation, confirmation, et depuis
 * le 2026-12-13 consultation du nom d'un titulaire), portait l'adresse e-mail,
 * le nom complet (non masqué par `logRedaction`) et les objets bruts de
 * vérification de l'e-mail et du téléphone. Drapeaux, statuts et dates ;
 * l'identifiant interne suffit pour retrouver le compte.
 */
function buildDebugUserSnapshot(user = null) {
  if (!user) return null;

  const sandbox = resolveSandboxFlags(user);

  return {
    id: cleanString(user._id || user.id),

    userType: cleanString(user.userType),
    role: cleanString(user.role),

    country: user.country || user.countryCode || null,
    currency: user.currency || user.currencyCode || user.defaultCurrency || null,

    isSandbox: sandbox.isSandbox,
    isReviewerAccount: sandbox.isReviewerAccount,
    sandboxReason: sandbox.sandboxReason,
    sandboxCreatedAt: sandbox.sandboxCreatedAt,
    sandboxDisabledAt: sandbox.sandboxDisabledAt,

    emailVerified: user.emailVerified,
    isEmailVerified: user.isEmailVerified,
    emailVerifiedAt: user.emailVerifiedAt || null,
    emailVerificationNested:
      user.verifications?.email?.verified ??
      user.verifications?.email?.status ??
      null,

    phoneVerified: user.phoneVerified,
    isPhoneVerified: user.isPhoneVerified,
    phoneVerifiedAt: user.phoneVerifiedAt || null,
    phoneVerificationNested:
      user.verifications?.phone?.verified ??
      user.verifications?.phone?.status ??
      null,

    kycStatus: user.kycStatus,
    kycLevel: user.kycLevel,
    kycVerified: user.kycVerified,
    isKycVerified: user.isKycVerified,

    accountStatus: user.accountStatus,
    status: user.status,
    staffStatus: user.staffStatus,

    isBlocked: user.isBlocked,
    blocked: user.blocked,
    isLoginDisabled: user.isLoginDisabled,
    hiddenFromTransfers: user.hiddenFromTransfers,
    frozenUntil: user.frozenUntil || null,

    isSystem: user.isSystem,
    systemType: user.systemType,

    isDeleted: user.isDeleted,
    deletedAt: user.deletedAt || null,
  };
}

function hydrateReqUserFromFreshProfile(req, user, snapshot) {
  const userId = cleanString(user?._id || user?.id);
  const sandbox = resolveSandboxFlags(user);

  const hydrated = {
    ...(ensurePlainObject(req.user) ? req.user : {}),

    _id: user._id,
    id: userId,
    userId,

    fullName: user.fullName || req.user?.fullName || "",
    email: user.email || req.user?.email || "",
    phone: user.phone || user.phoneNumber || req.user?.phone || "",

    country:
      user.country ||
      user.selectedCountry ||
      user.residenceCountry ||
      req.user?.country ||
      "",

    countryCode: user.countryCode || req.user?.countryCode || "",

    currency:
      user.currency ||
      user.currencyCode ||
      user.defaultCurrency ||
      user.wallet?.currency ||
      req.user?.currency ||
      "",

    currencyCode:
      user.currencyCode ||
      user.currency ||
      user.defaultCurrency ||
      req.user?.currencyCode ||
      "",

    /**
     * Le rôle est celui que `protect` a décidé, JAMAIS celui relu en base : une
     * identité seulement ASSERTÉE y est ramenée à `user`, et le profil frais
     * ne doit pas la rehausser (il rendait son rôle réel à un administrateur
     * asserté par en-tête).
     */
    role: req.user?.role || "user",
    userType: user.userType || req.user?.userType,

    accountStatus: user.accountStatus || user.status || "active",
    status: user.status || user.accountStatus || "active",

    emailVerified: snapshot.emailVerified === true,
    isEmailVerified: snapshot.emailVerified === true,

    phoneVerified: snapshot.phoneVerified === true,
    isPhoneVerified: snapshot.phoneVerified === true,

    kycStatus: user.kycStatus,
    kycLevel: user.kycLevel,
    kycVerified: snapshot.kycVerified === true,
    isKycVerified: snapshot.kycVerified === true,

    isBlocked: user.isBlocked === true,
    blocked: user.blocked === true,
    isLoginDisabled: user.isLoginDisabled === true,
    hiddenFromTransfers: user.hiddenFromTransfers === true,

    isSystem: user.isSystem === true,
    systemType: user.systemType || null,

    isDeleted: user.isDeleted === true,
    deletedAt: user.deletedAt || null,

    mode: sandbox.mode,
    sandboxGroupId: user.sandboxGroupId ? String(user.sandboxGroupId) : null,
    isSandbox: sandbox.isSandbox,
    isReviewerAccount: sandbox.isReviewerAccount,
    sandboxReason: sandbox.sandboxReason,
    sandboxCreatedAt: sandbox.sandboxCreatedAt,
    sandboxDisabledAt: sandbox.sandboxDisabledAt,
  };

  req.user = hydrated;

  if (ensurePlainObject(req.auth)) {
    req.auth = {
      ...req.auth,
      _id: user._id,
      id: userId,
      userId,
      email: hydrated.email,
      phone: hydrated.phone,
      country: hydrated.country,
      currency: hydrated.currency,
      emailVerified: hydrated.emailVerified,
      phoneVerified: hydrated.phoneVerified,
      kycVerified: hydrated.kycVerified,
      accountStatus: hydrated.accountStatus,
      isSandbox: hydrated.isSandbox,
      isReviewerAccount: hydrated.isReviewerAccount,
      sandboxReason: hydrated.sandboxReason,
    };
  }
}

async function findFreshUser(req) {
  const User = runtime.User;

  if (!User) {
    throw createError(
      500,
      "User model indisponible pour contrôle transactionnel."
    );
  }

  const requesterId = getRequesterId(req);
  const select = getUserSelectString();

  if (!requesterId) {
    const err = createError(401, "Utilisateur non authentifié.");
    err.code = "USER_NOT_AUTHENTICATED";
    err.requiresVerification = false;
    throw err;
  }

  const user = await User.findById(requesterId).select(select).lean();

  if (!user) {
    const err = createError(401, "Profil utilisateur introuvable.");
    err.code = "USER_PROFILE_NOT_FOUND";
    err.requiresVerification = true;
    throw err;
  }

  return user;
}

/**
 * Fabrique du garde d'éligibilité (2026-12-13).
 *
 * Une seule implémentation de la règle, deux usages :
 *   - `annotateBody: true` (défaut) — `/initiate`, `/confirm` : l'instantané
 *     d'éligibilité est recopié dans `req.body.metadata` / `req.body.meta`
 *     pour être figé sur la transaction ;
 *   - `annotateBody: false` — route qui n'écrit rien : corps INTACT.
 *
 */
function createTransactionEligibilityGuard({ annotateBody = true } = {}) {
  return async function requireTransactionEligibility(req, res, next) {
    return runEligibilityGuard(req, res, next, { annotateBody });
  };
}

async function runEligibilityGuard(req, res, next, { annotateBody }) {
  const logger = getLogger();

  try {
    const user = await findFreshUser(req);
    const snapshot = buildEligibilitySnapshot(user);

    try {
      logger.info?.("[TX ELIGIBILITY] fresh user loaded", {
        userId: cleanString(user?._id || user?.id),
        path: req.originalUrl || req.url,
        method: req.method,
        eligibilitySnapshot: snapshot,
        rawUserFlags: buildDebugUserSnapshot(user),
      });
    } catch {}

    const result = assertUserCanTransact(user, {
      roleLabel: "utilisateur",
      codePrefix: "USER",
    });

    const requesterSnapshot = result.snapshot || snapshot;
    const sandbox = resolveSandboxFlags(user);

    hydrateReqUserFromFreshProfile(req, user, requesterSnapshot);

    req.transactionEligibility = {
      ok: true,
      checkedAt: new Date().toISOString(),
      user: {
        ...requesterSnapshot,
        isSandbox: sandbox.isSandbox,
        isReviewerAccount: sandbox.isReviewerAccount,
        sandboxReason: sandbox.sandboxReason,
      },
    };

    req.verifiedUserProfile = {
      ...user,
      isSandbox: sandbox.isSandbox,
      isReviewerAccount: sandbox.isReviewerAccount,
      sandboxReason: sandbox.sandboxReason,
    };

    if (annotateBody) {
      const body = ensurePlainObject(req.body);

      body.metadata = mergeEligibilityMetadata(body.metadata, {
        requester: req.transactionEligibility.user,
      });

      body.meta = mergeEligibilityMetadata(body.meta, {
        requester: req.transactionEligibility.user,
      });

      req.body = body;
    }

    try {
      logger.info?.("[TX ELIGIBILITY] req.user hydrated", {
        userId: req.user?.id || req.user?._id || null,
        emailVerified: req.user?.emailVerified,
        phoneVerified: req.user?.phoneVerified,
        kycVerified: req.user?.kycVerified,
        isSandbox: req.user?.isSandbox === true,
        isReviewerAccount: req.user?.isReviewerAccount === true,
        sandboxReason: req.user?.sandboxReason || null,
        path: req.originalUrl || req.url,
      });
    } catch {}

    return next();
  } catch (err) {
    try {
      logger.warn?.("[TX ELIGIBILITY] transaction blocked", {
        code: err.code || "TRANSACTION_ELIGIBILITY_FAILED",
        status: err.status || err.statusCode || 403,
        message: err.message,
        details: Array.isArray(err.details) ? err.details : [],
        userId: getRequesterId(req) || null,
        path: req.originalUrl || req.url,
        method: req.method,
      });
    } catch {}

    const { status, body } = buildResponseError(err);

    return res.status(status).json(body);
  }
}

/** Garde historique de `/initiate` et `/confirm` : comportement inchangé. */
const requireTransactionEligibility = createTransactionEligibilityGuard();

/**
 * Comptes VÉRIFIÉS seulement, sans rien écrire (2026-12-13) : KYC validé,
 * e-mail et téléphone confirmés, compte non bloqué — la règle d'envoi, sur
 * une route de consultation. Identité de `protect` seulement, corps intact.
 */
const requireVerifiedAccount = createTransactionEligibilityGuard({
  annotateBody: false,
});

module.exports = requireTransactionEligibility;
module.exports.createTransactionEligibilityGuard = createTransactionEligibilityGuard;
module.exports.requireVerifiedAccount = requireVerifiedAccount;