"use strict";

/**
 * /api/v1/limit-policies — gouvernance des plafonds (2026-10-17).
 *
 * Interne uniquement (`internalProtect`) : la passerelle relaie les appels du
 * back-office après contrôle du rôle, et Tx-Core RECONTRÔLE le rôle de
 * l'agent, relu en base (`limitPolicyService.assertLimitStaff`) — un jeton
 * interne seul ne change aucun plafond.
 */

const express = require("express");
const { param, body } = require("express-validator");

const { staffOnly } = require("../middleware/internalCaller");
const { LIMIT_STAFF_ROLES } = require("../services/limits/limitPolicyService");
const requestValidator = require("../middleware/requestValidator");
const ctrl = require("../controllers/limitsController");

const router = express.Router();

const version = param("version").isInt({ min: 1 }).toInt();

const staff = staffOnly(LIMIT_STAFF_ROLES);

router.get("/", staff, ctrl.listPolicies);

router.post(
  "/",
  staff,
  body("limits").isObject().withMessage("Politique requise."),
  body("reason").isString().trim().isLength({ min: 10, max: 1000 }).withMessage("Motif de 10 à 1000 caractères."),
  requestValidator,
  ctrl.proposePolicy
);

router.post("/:version/approve", staff, version, requestValidator, ctrl.approvePolicy);

router.post(
  "/:version/reject",
  staff,
  version,
  body("reason").isString().trim().isLength({ min: 5, max: 1000 }).withMessage("Motif de rejet requis."),
  requestValidator,
  ctrl.rejectPolicy
);

module.exports = router;
