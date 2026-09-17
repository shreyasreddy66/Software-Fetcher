"use strict";

const logger = require("../logger");
const folder = require("./folder");
const nexus = require("./nexus");

const HANDLERS = {
  folder,
  nexus,
};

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
    const handler = HANDLERS[dest.type];
    if (!handler) {
      logger.error(`Unknown destination type "${dest.type}". Skipping.`);
      results.push({ type: dest.type, ok: false, error: "unknown destination type" });
      continue;
    }
    try {
      const r = await handler.deliver(dest, artifact);
      logger.success(`Delivered ${artifact.assetName} -> [${dest.type}] ${r.location}`);
      results.push({ type: dest.type, ok: true, location: r.location, link: r.link });
    } catch (err) {
      logger.error(`Delivery to [${dest.type}] failed for ${artifact.assetName}: ${err.message}`);
      results.push({ type: dest.type, ok: false, error: err.message });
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
    .map((d) => (d.type === "nexus" ? `nexus:${d.repo || "?"}` : `folder`))
    .join(", ");
}

module.exports = { deliverAll, getDestinations, describe };
