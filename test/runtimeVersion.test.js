"use strict";

/**
 * Une seule version de Node : celle que Render lit (`engines`), celle de l'image
 * et celle de l'intégration continue. `engines` est resté à 20, sans maintenance
 * depuis avril 2026, pendant que l'image était déjà en 22.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const majors = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((m) => m[1]))];

test("package.json, verrou, image et intégration continue : la même version de Node", () => {
  const declared = JSON.parse(read("package.json")).engines.node;
  assert.match(declared, /^\d+\.x$/, "borne haute obligatoire : sans elle, Render prend la dernière version sortie");
  const major = declared.split(".")[0];

  assert.equal(JSON.parse(read("package-lock.json")).packages[""].engines.node, declared);
  assert.deepEqual(majors(read("Dockerfile"), /^FROM node:(\d+)/gm), [major]);
  assert.deepEqual(majors(read(".github/workflows/ci.yml"), /node-version:\s*"(\d+)/g), [major]);
});
