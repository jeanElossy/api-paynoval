"use strict";

const router = require("express").Router();
const { serviceOnly } = require("../middleware/internalCaller");
const ctrl = require("../controllers/internalTransactions.controller");

// Monté dans server.js via:
// app.use("/api/v1/internal", internalTxRoutes);
// => POST /api/v1/internal/transactions/import
//
// Appel de service : ne pas joindre `x-user-id` (403 `SERVICE_ONLY`). La recopie
// du backend (`txCoreMirror.js`, `txMirrorOutboxWorker.js`), jamais démarrée,
// l'envoie encore : à retirer si on la remet en service.
router.post("/transactions/import", serviceOnly, ctrl.importTransaction);

module.exports = router;
