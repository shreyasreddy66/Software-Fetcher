"use strict";

const fs = require("fs");
const path = require("path");

const os = require("os");

const logger = require("./logger");
const state = require("./state");
const downloader = require("./downloader");
const alerter = require("./alerter");
const githubSource = require("./sources/github");
const directSource = require("./sources/direct");
const jsonFeedSource = require("./sources/json-feed");
const scrapeSource = require("./sources/scrape");
const sourceforgeSource = require("./sources/sourceforge");

const SOURCES = {
  github: githubSource,
  direct: directSource,
  "json-feed": jsonFeedSource,
  scrape: scrapeSource,
  sourceforge: sourceforgeSource,
};

// Project root is one level up from src/.
const PROJECT_ROOT = path.join(__dirname, "..");

/**
 * Resolve a configured download directory into an absolute, portable path.
 *
 * Supported forms (so the tool works on any machine with no edits):
 *   - unset / ""      -> <project root>/downloads
 *   - "~" or "~/x"    -> user home directory (cross-platform)
 *   - "${cwd}/x"      -> relative to the project root
 *   - "downloads/x"   -> relative paths resolve against the project root
 *   - "C:\\abs\\path" -> absolute paths are used as-is
 *
 * The DOWNLOAD_DIR environment variable, if set, overrides the config value.
 */
function resolveDownloadDir(configured) {
  let value = process.env.DOWNLOAD_DIR || configured || "";
  value = String(value).trim();

  // Default: a downloads folder inside the project.
  if (!value) {
    return path.join(PROJECT_ROOT, "downloads");
  }

  // Home directory expansion.
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }

  // Explicit project-root placeholder.
  value = value.replace(/\$\{cwd\}/g, PROJECT_ROOT);

  // Absolute paths are used verbatim; relative paths resolve against the root.
  if (path.isAbsolute(value)) {
    return path.normalize(value);
  }
  return path.resolve(PROJECT_ROOT, value);
}

function loadConfig() {
  const configPath = path.join(__dirname, "..", "config", "software.json");
  if (!fs.existsSync(configPath)) {
    throw new Error(`Config not found at ${configPath}`);
  }
  const raw = fs.readFileSync(configPath, "utf8");
  const config = JSON.parse(raw);

  // Normalize the download directory to an absolute, portable path.
  config.downloadDir = resolveDownloadDir(config.downloadDir);
  return config;
}

/**
 * Process a single software entry: resolve latest stable, compare with tracked
 * version (or content fingerprint), download if new, and alert.
 */
async function processEntry(entry, config, currentState) {
  // Tier 3 / manual entries: nothing to fetch automatically. Just note them.
  if (entry.source === "manual") {
    logger.info(
      `${entry.name}: manual acquisition required — ${entry.note || "see vendor."} Skipping.`
    );
    state.update(currentState, entry.id, {
      lastCheckedAt: new Date().toISOString(),
      manual: true,
      note: entry.note || null,
    });
    state.save(currentState);
    return;
  }

  const source = SOURCES[entry.source];
  if (!source) {
    logger.error(`Unknown source "${entry.source}" for ${entry.id}. Skipping.`);
    return;
  }

  logger.info(`Checking ${entry.name} (${entry.repo || entry.source})...`);

  let latest;
  try {
    latest = await source.resolveLatest(entry);
  } catch (err) {
    logger.error(`Failed to resolve latest for ${entry.name}: ${err.message}`);
    return;
  }

  const previous = state.get(currentState, entry.id);
  const previousVersion = previous ? previous.fetchedVersion : null;
  const previousFingerprint = previous ? previous.fingerprint : null;
  const nowIso = new Date().toISOString();

  const useFingerprint = latest.versionStrategy === "content-hash";

  logger.info(
    `${entry.name}: latest = ${latest.version}` +
      (useFingerprint ? " (change-tracked)" : "") +
      ` | last fetched = ${previousVersion || "none"}`
  );

  // Record the check + latest known version regardless of download outcome.
  state.update(currentState, entry.id, {
    lastCheckedAt: nowIso,
    latestVersion: latest.version,
    latestReleaseUrl: latest.releaseUrl,
    latestPublishedAt: latest.publishedAt,
    latestFingerprint: latest.fingerprint || null,
  });

  // Decide whether this is new. For content-hash sources, compare the server
  // fingerprint; for versioned sources, compare the version string.
  let isNew;
  if (useFingerprint) {
    const alreadyHave = previous && previous.filePath && fs.existsSync(previous.filePath);
    isNew = !alreadyHave || previousFingerprint !== latest.fingerprint;
  } else {
    isNew = previousVersion !== latest.version;
  }

  if (!isNew) {
    logger.info(`${entry.name} is already up to date (${latest.version}). No download needed.`);
    state.save(currentState);
    return;
  }

  // New version -> download into the configured download directory.
  logger.info(`New version detected for ${entry.name}: ${latest.version}. Downloading...`);

  let result;
  try {
    result = await downloader.fetchAsset(config.downloadDir, latest.assetName, latest.downloadUrl);
  } catch (err) {
    logger.error(`Download failed for ${entry.name} ${latest.version}: ${err.message}`);
    state.save(currentState);
    return;
  }

  const sizeMb = (result.bytes / (1024 * 1024)).toFixed(2);
  if (result.skipped) {
    logger.info(`File already present (${result.filePath}, ${sizeMb} MB); recording version.`);
  } else {
    logger.success(`Downloaded ${entry.name} ${latest.version} (${sizeMb} MB) to ${result.filePath}`);
  }

  state.update(currentState, entry.id, {
    fetchedVersion: latest.version,
    fetchedAt: nowIso,
    assetName: latest.assetName,
    filePath: result.filePath,
    fingerprint: latest.fingerprint || null,
  });
  state.save(currentState);

  alerter.alertNewVersion({
    name: entry.name,
    version: latest.version,
    previousVersion,
    filePath: result.filePath,
  });
}

/**
 * Run one full check cycle across all enabled software entries.
 */
async function runOnce() {
  logger.info("=== Software fetch cycle started ===");
  const config = loadConfig();
  const currentState = state.load();

  const entries = (config.software || []).filter((e) => e.enabled !== false);
  if (entries.length === 0) {
    logger.warn("No enabled software entries in config.");
  }

  for (const entry of entries) {
    await processEntry(entry, config, currentState);
  }

  logger.info("=== Software fetch cycle finished ===");
}

/**
 * Print a human-readable status report from tracked state + config.
 */
function printStatus() {
  const config = loadConfig();
  const currentState = state.load();

  console.log("\nSoftware Fetcher — Status");
  console.log("Download directory: " + config.downloadDir);
  console.log("-".repeat(70));

  for (const entry of config.software || []) {
    const s = state.get(currentState, entry.id) || {};

    if (entry.source === "manual") {
      console.log(`\n${entry.name} [${entry.id}]  (MANUAL / not auto-fetched)`);
      console.log(`  Reason            : ${entry.note || "requires manual acquisition"}`);
      continue;
    }

    console.log(`\n${entry.name} [${entry.id}]`);
    console.log(`  Source            : ${entry.source}`);
    console.log(`  Enabled           : ${entry.enabled !== false}`);
    console.log(`  Last fetched ver. : ${s.fetchedVersion || "never"}`);
    console.log(`  Last fetched at   : ${s.fetchedAt || "-"}`);
    console.log(`  Latest known ver. : ${s.latestVersion || "unknown"}`);
    console.log(`  Last checked at   : ${s.lastCheckedAt || "-"}`);
    console.log(`  Saved file        : ${s.filePath || "-"}`);
    if (s.fetchedVersion && s.latestVersion && s.fetchedVersion !== s.latestVersion) {
      console.log(`  >> UPDATE AVAILABLE: ${s.fetchedVersion} -> ${s.latestVersion}`);
    }
  }
  console.log("");
}

module.exports = { runOnce, printStatus, loadConfig };
