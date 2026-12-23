"use strict";

/** `/healthz` dit quelle version tourne (2026-12-23) : vérifiable de l'extérieur après une mise en ligne. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { releaseId } = require("../src/utils/releaseId");

const SHA = "586f0139abcdef0123456789abcdef0123456789";

test("commit court, celui de Render à défaut ; inconnu ⇒ null, jamais deviné", () => {
  assert.equal(releaseId({ RENDER_GIT_COMMIT: SHA }), "586f013");
  assert.equal(releaseId({ GIT_COMMIT_SHA: "ABCDEF1234", RENDER_GIT_COMMIT: SHA }), "abcdef1");
  for (const bad of [undefined, "", "latest", "mongodb://secret"]) assert.equal(releaseId({ RENDER_GIT_COMMIT: bad }), null);
});

test("servi par /healthz", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  const route = source.slice(source.indexOf('app.get("/healthz"'));
  assert.ok(route.slice(0, route.indexOf(");")).includes("version: releaseId()"));
});
