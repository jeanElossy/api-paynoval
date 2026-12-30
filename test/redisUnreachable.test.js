"use strict";

/**
 * REDIS INJOIGNABLE OU FIGÉ (2026-12-30). Défaut couvert, mesuré sur banc : adresse
 * Redis muette au démarrage ⇒ la file d'attente d'ioredis restait ouverte et les
 * requêtes attendaient avec elle. Aucun Redis ici : doublures seulement.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { createResilientStore } = require("../src/services/resilientStore");
const { COMMAND_TIMEOUT_MS, closeOfflineQueueWhenReady } = require("../src/services/redisStoreSafety");

const never = () => new Promise(() => {});
const memory = () => ({ increment: async () => ({ totalHits: 1, from: "memory" }) });

function fakeClient() {
  const listeners = {};
  return {
    options: { enableOfflineQueue: true },
    once(event, fn) { listeners[event] = fn; return this; },
    emit: (event) => listeners[event]?.(),
  };
}

test("⚠️ un compteur qui ne répond pas ne retient pas la requête", async () => {
  const store = createResilientStore({ primary: { increment: never }, fallback: memory(), timeoutMs: 20 });
  const started = Date.now();
  const first = await store.increment("k");
  assert.equal(first.from, "memory");
  assert.equal(Date.now() - started < 400, true);
  assert.equal(store.__state().degraded, true);
});

test("un compteur qui répond à temps est gardé, et rien ne reste en attente", async () => {
  const store = createResilientStore({ primary: { increment: async () => ({ totalHits: 3, from: "redis" }) }, fallback: memory(), timeoutMs: 20 });
  assert.equal((await store.increment("k")).from, "redis");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(store.__state().degraded, false);
});

test("⚠️ échec de la première connexion : la file se ferme, et le journal le dit", () => {
  const lines = [];
  const client = fakeClient();
  closeOfflineQueueWhenReady(client, { failFast: true, logger: { warn: (m) => lines.push(m) } });
  assert.equal(client.options.enableOfflineQueue, true);
  client.emit("close");
  assert.equal(client.options.enableOfflineQueue, false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /injoignable/);
});

test("client d'abonnement : la file reste ouverte jusqu'à la connexion", () => {
  const client = fakeClient();
  closeOfflineQueueWhenReady(client);
  client.emit("close");
  assert.equal(client.options.enableOfflineQueue, true);
  client.emit("ready");
  assert.equal(client.options.enableOfflineQueue, false);
});

test("câblage : le client partagé a un délai par commande et ferme sa file au premier échec", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.match(src, /commandTimeout: COMMAND_TIMEOUT_MS/);
  assert.match(src, /failFast: true/);
  assert.equal(COMMAND_TIMEOUT_MS > 0 && COMMAND_TIMEOUT_MS <= 2000, true);
  // Un abonnement, lui, attend la connexion.
  assert.equal((src.match(/duplicate\(\{ enableOfflineQueue: true, commandTimeout: undefined \}\)/g) || []).length, 2);
});
