"use strict";

/**
 * Version installée : les sept premiers caractères du commit. `RENDER_GIT_COMMIT`
 * est posée par Render à chaque mise en ligne ; `GIT_COMMIT_SHA` reste prioritaire
 * pour un autre hébergeur. `null` si l'on ne sait pas : jamais une version devinée.
 */
function releaseId(env = process.env) {
  const sha = String(env.GIT_COMMIT_SHA || env.RENDER_GIT_COMMIT || "").trim();
  return /^[a-f0-9]{7,40}$/i.test(sha) ? sha.slice(0, 7).toLowerCase() : null;
}

module.exports = { releaseId };
