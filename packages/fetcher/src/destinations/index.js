"use strict";

const logger = require("../logger");
const folder = require("./folder");
const nexus = require("./nexus");

const HANDLERS = {
  folder,
  nexus,
};

/**
 * A distinct, human-readable label for a destination so two nexus environments
 * are reported separately. Prefers an explicit `dest.label`, else derives one
 * from the type (`nexus:<repo>` / `folder`).
 */
function labelOf(dest) {
  if (dest && typeof dest.label === "string" && dest.label.trim()) {
    return dest.label.trim();
  }
  return dest && dest.type === "nexus" ? `nexus:${(dest && dest.repo) || "?"}` : "folder";
}

/**
 * Default destinations when none are configured: a single local folder
 * (preserves the original behaviour + DOWNLOAD_DIR override).
 */
function getDestinations(config) {
  const list = Array.isArray(config.destinations) ? config.destinations : null;
  if (!list || list.length === 0) {
    return [{ type: "folder", path: config.downloadDir || "", envOverride: true }];
  }
  return list;
}

/**
 * Ship a staged artifact to every enabled destination.
 *
 * @param {object} config    full app config
 * @param {object} artifact  { app, version, assetName, stagedPath }
 * @returns {Promise<Array<{type,ok,location,link,error}>>}
 */
async function deliverAll(config, artifact) {
  const dests = getDestinations(config);
  const results = [];

  for (const dest of dests) {
    if (dest.enabled === false) continue;
    const label = labelOf(dest);
    const handler = HANDLERS[dest.type];
    if (!handler) {
      logger.error(`Unknown destination type "${dest.type}". Skipping.`);
      results.push({ type: dest.type, label, ok: false, error: "unknown destination type" });
      continue;
    }
    try {
      const r = await handler.deliver(dest, artifact);
      logger.success(`Delivered ${artifact.assetName} -> [${label}] ${r.location}`);
      results.push({ type: dest.type, label, ok: true, location: r.location, link: r.link });
    } catch (err) {
      logger.error(`Delivery to [${label}] failed for ${artifact.assetName}: ${err.message}`);
      results.push({ type: dest.type, label, ok: false, error: err.message });
    }
  }

  return results;
}

/**
 * Describe configured destinations for logging/status (no secrets).
 */
function describe(config) {
  return getDestinations(config)
    .filter((d) => d.enabled !== false)
    .map((d) => labelOf(d))
    .join(", ");
}

/**
 * Run retention/cleanup on every enabled Nexus destination that has a
 * `retention` block with `enabled: true`. Currently only Nexus supports it
 * (folder deliveries keep every version by design). Returns one result per
 * destination that ran; an empty array means nothing was configured.
 */
async function purgeRetention(config, { force = false } = {}) {
  const results = [];
  // Build the per-package override lookup once (app folder key -> entry
  // retention block) so purgeOldVersions can resolve each app's effective rule.
  const overrides = nexus.buildRetentionOverrides(config.software || []);
  for (const dest of getDestinations(config)) {
    if (dest.enabled === false) continue;
    if (dest.type !== "nexus") continue;
    if (!dest.retention) continue;
    // During a fetch cycle, only run when retention.enabled is true. On demand
    // (force=true, e.g. the UI button or `npm run purge`), run any nexus
    // destination that has a retention block — the click is the opt-in.
    if (!force && dest.retention.enabled !== true) continue;

    try {
      const summary = await nexus.purgeOldVersions(dest, overrides);
      results.push({ repo: dest.repo, label: labelOf(dest), ok: true, ...summary });
    } catch (err) {
      logger.error(`Nexus retention on "${dest.repo}" failed: ${err.message}`);
      results.push({ repo: dest.repo, label: labelOf(dest), ok: false, error: err.message });
    }
  }
  return results;
}

module.exports = { deliverAll, getDestinations, describe, purgeRetention, labelOf };
