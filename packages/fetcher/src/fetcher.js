"use strict";

const fs = require("fs");
const path = require("path");

const os = require("os");

const logger = require("./logger");
const state = require("./state");
const downloader = require("./downloader");
const alerter = require("./alerter");
const destinations = require("./destinations");
const template = require("./template");
const emailer = require("./emailer");
const spoccAudit = require("./spocc-audit");
const githubSource = require("./sources/github");
const directSource = require("./sources/direct");
const jsonFeedSource = require("./sources/json-feed");
const { compareSemver } = jsonFeedSource;
const scrapeSource = require("./sources/scrape");
const sourceforgeSource = require("./sources/sourceforge");
const esriPatchesSource = require("./sources/esri-patches");

const SOURCES = {
  github: githubSource,
  direct: directSource,
  "json-feed": jsonFeedSource,
  scrape: scrapeSource,
  sourceforge: sourceforgeSource,
  "esri-patches": esriPatchesSource,
};

// Project root is one level up from src/.
const PROJECT_ROOT = path.join(__dirname, "..");

/**
 * True only for a REAL, comparable semver label; false for a date-shaped
 * fallback label ("YYYY-MM-DD"), the literal "latest", empty/null, or anything
 * whose leading segment isn't numeric. Used to gate the never-downgrade clamp
 * below: a real version replacing a stored DATE is an upgrade/transition, not a
 * downgrade, so the clamp must only compare semver-vs-semver. This mirrors the
 * `latest.realVersion` signal from direct.js for the PREVIOUS stored label.
 */
function isComparableSemver(label) {
  if (!label) return false;
  const s = String(label).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return false; // Last-Modified date fallback
  if (s === "latest") return false; // no-version fallback
  const first = parseInt(s.replace(/^v/i, "").split(/[.+-]/)[0], 10);
  return Number.isFinite(first);
}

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
  if (!fs.existsSync(configPath)) {  // nosemgrep: eslint.detect-non-literal-fs-filename
    throw new Error(`Config not found at ${configPath}`);
  }
  const raw = fs.readFileSync(configPath, "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
  const config = JSON.parse(raw);

  // Normalize the download directory to an absolute, portable path.
  config.downloadDir = resolveDownloadDir(config.downloadDir);
  return config;
}

/**
 * Determine how an entry is handled:
 *   "detect"   -> version-only detection, no download
 *   "download" -> download + deliver to destinations
 *
 * Rules:
 *   - source "manual"            -> always detect (never downloadable)
 *   - source "scrape"            -> detect-only (per requirement)
 *   - explicit entry.mode        -> honored ("detect" | "download")
 *   - everything else            -> download
 */
function resolveMode(entry) {
  if (entry.mode === "detect" || entry.mode === "download") return entry.mode;
  if (entry.source === "manual") return "detect";
  if (entry.source === "scrape") return "detect";
  if (entry.source === "esri-patches") return "detect";
  return "download";
}

/**
 * Whether software downloads are enabled. Env DOWNLOADS_ENABLED (true/false/1/0)
 * wins over config `downloads.enabled`; absent in both means enabled (default).
 * When disabled the cycle still checks versions but downloads/delivers nothing.
 */
function isDownloadsEnabled(config) {
  const raw = process.env.DOWNLOADS_ENABLED;
  if (raw !== undefined && String(raw).trim() !== "") {
    const v = String(raw).trim().toLowerCase();
    if (v === "false" || v === "0") return false;
    if (v === "true" || v === "1") return true;
  }
  const cfg = config && config.downloads;
  return !(cfg && cfg.enabled === false);
}

/**
 * Version-only detection (no download). Used for manual entries and for
 * detect-only sources (e.g. scrape). Resolves just the latest version, tracks
 * it, and records an "update available" item in the run report when it changes.
 *
 * For a manual entry, the version source can come from `entry.versionCheck`
 * (a nested source spec). For a normal source in detect mode, the entry's own
 * source fields are used directly.
 */
/**
 * Handle a "patch-set" resolution (e.g. Esri): the resolver returns a list of
 * patches; we alert on patches we haven't seen before (by patch id).
 *
 * First run establishes a baseline WITHOUT alerting on the whole existing set
 * (that would be noise). Set entry.alertOnFirstRun=true to alert on all
 * currently-published patches the first time instead.
 */
function detectPatchSet(entry, resolved, currentState, report, nowIso) {
  const patches = resolved.patches || [];
  const prev = state.get(currentState, entry.id) || {};
  const seen = new Set(prev.seenPatchIds || []);
  const firstRun = !prev.seenPatchIds;

  const newPatches = patches.filter((p) => !seen.has(p.id));

  // Group the already-matched patches by product for the dashboard row, keeping
  // only the LATEST patch per product (not every patch). A patch's `products`
  // is a comma-joined string; split it so a multi-product patch is considered
  // under EACH product it lists. We do NOT touch the match/filter in
  // esri-patches.js — this only summarizes what was already matched. `patches`
  // is already newest-first by releaseDate, so the FIRST patch seen for a
  // product (iteration order) is that product's latest. `count` keeps the true
  // number of patches for that product so the UI can show "latest of N".
  const groupMap = new Map(); // product name -> { latest patch, count }
  for (const p of patches) {
    const names = String(p.products || "")
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean);
    for (const name of names) {
      let group = groupMap.get(name);
      if (!group) {
        group = {
          product: name,
          count: 0,
          latestPatch: {
            name: p.name,
            qfeId: p.qfeId,
            version: p.version,
            releaseDate: p.releaseDate,
            critical: !!p.critical,
            url: p.url || null,
            fileUrl: (p.files && p.files[0]) || null,
            // "New since last check": this product's latest patch wasn't in the
            // previous run's seen-id set. Suppressed on the first run (which is
            // a silent baseline), matching how new-patch alerts behave.
            isNew: !firstRun && !seen.has(p.id),
          },
        };
        groupMap.set(name, group);
      }
      // `patches` is newest-first, so the first one stored is already the
      // latest; later patches for the same product only bump the count.
      group.count += 1;
    }
  }
  const patchesByProduct = Array.from(groupMap.values()).sort((a, b) =>
    a.product.localeCompare(b.product)
  );

  // Persist the full current set of ids + a summary.
  state.update(currentState, entry.id, {
    lastCheckedAt: nowIso,
    detectOnly: true,
    esriPatchSet: true,
    note: entry.note || null,
    patchCount: patches.length,
    patchesByProduct,
    seenPatchIds: patches.map((p) => p.id),
    latestPatch: patches[0]
      ? {
          name: patches[0].name,
          qfeId: patches[0].qfeId,
          releaseDate: patches[0].releaseDate,
          url: patches[0].url || null,
          fileUrl: (patches[0].files && patches[0].files[0]) || null,
        }
      : null,
    detectedVersion: `${patches.length} patch(es)`,
    detectedAt: newPatches.length ? nowIso : prev.detectedAt || nowIso,
  });
  state.save(currentState);

  logger.info(
    `${entry.name}: ${patches.length} matching patch(es); ${newPatches.length} new` +
      (firstRun ? " (first run — baseline)" : "")
  );

  const alertThese = firstRun && entry.alertOnFirstRun !== true ? [] : newPatches;

  for (const p of alertThese) {
    const label = `${p.name}${p.qfeId ? ` [${p.qfeId}]` : ""}${p.critical ? " (CRITICAL)" : ""}`;
    report.available.push({
      name: `${entry.name}: ${label}`,
      version: `${p.version} · ${p.releaseDate || "date n/a"}`,
      previousVersion: null,
      note: `New Esri patch — ${p.products || entry.name}. Install manually / via the Esri patch sync.`,
      link: p.url || (p.files && p.files[0]) || null,
    });
    alerter.alertVersionAvailable({
      name: `${entry.name}: ${label}`,
      version: p.releaseDate || p.version,
      previousVersion: null,
      note: "New Esri patch available.",
    });
  }

  if (firstRun && alertThese.length === 0 && patches.length > 0) {
    logger.info(
      `${entry.name}: recorded ${patches.length} existing patch(es) as baseline (no alerts on first run).`
    );
  }
}

async function detectVersion(entry, currentState, report, opts = {}) {
  const nowIso = new Date().toISOString();
  const isManual = entry.source === "manual";

  // Figure out which resolver + fields to use.
  let sourceName;
  let resolverEntry;
  if (isManual) {
    if (!entry.versionCheck) {
      logger.info(
        `${entry.name}: manual — ${entry.note || "see vendor."} (no version check configured)`
      );
      state.update(currentState, entry.id, {
        lastCheckedAt: nowIso,
        manual: true,
        note: entry.note || null,
      });
      state.save(currentState);
      return;
    }
    sourceName = entry.versionCheck.source;
    resolverEntry = Object.assign({ id: entry.id }, entry.versionCheck);
  } else {
    sourceName = entry.source;
    resolverEntry = entry;
  }

  const source = SOURCES[sourceName];
  if (!source) {
    const msg = `${entry.name}: unknown detection source "${sourceName}". Skipping.`;
    logger.error(msg);
    report.errors.push(msg);
    return;
  }

  logger.info(`Checking ${entry.name} version (detect-only)...`);

  let resolved;
  try {
    resolved = await source.resolveLatest(resolverEntry);
  } catch (err) {
    const msg = `Version check failed for ${entry.name}: ${err.message}`;
    logger.error(msg);
    report.errors.push(msg);
    state.update(currentState, entry.id, {
      lastCheckedAt: nowIso,
      manual: isManual,
      note: entry.note || null,
    });
    state.save(currentState);
    return;
  }

  // Patch-set sources (e.g. Esri) return a LIST of patches rather than a single
  // version. Diff against the patch ids we've already seen and alert on each
  // NEW one — this is how patch/QFE-level releases get detected.
  if (resolved.versionStrategy === "patch-set") {
    detectPatchSet(entry, resolved, currentState, report, nowIso);
    return;
  }

  const previous = state.get(currentState, entry.id) || {};
  // For a download-mode entry checked while downloads are disabled, baseline
  // against the last fetched version so unchanged software does not alert.
  const previousDetected =
    previous.detectedVersion || (opts.versionOnly ? previous.fetchedVersion : null) || null;
  const latestVersion = resolved.version;
  const changed = previousDetected !== latestVersion;

  state.update(currentState, entry.id, {
    lastCheckedAt: nowIso,
    manual: isManual,
    detectOnly: !isManual && !opts.versionOnly,
    note: entry.note || null,
    ...(opts.versionOnly ? { latestVersion } : {}),
    detectedVersion: latestVersion,
    detectedAt: changed ? nowIso : previous.detectedAt || nowIso,
    // How the version was resolved: a real HTML scrape ("scrape") or the Esri
    // patch-feed fallback ("patch-fallback"). Carries the patch link fields so
    // the dashboard can mark the row patch-derived and link to it.
    versionSource: resolved.versionSource || "scrape",
    patchFallback: resolved.patchFallback || null,
  });
  state.save(currentState);

  const acknowledged = previous.acknowledgedVersion || null;
  logger.info(
    `${entry.name}: latest available = ${latestVersion} | last detected = ${previousDetected || "none"}` +
      (acknowledged ? ` | acknowledged = ${acknowledged}` : "")
  );

  // Work out a "where to get it" link for the email/status:
  //  1. a real download URL the resolver produced (scrape/json-feed with a
  //     downloadUrl template), else
  //  2. an explicit infoUrl on the entry (or its versionCheck) — e.g. a vendor
  //     product page for licensed software, else
  //  3. null (nothing to link).
  const downloadLink =
    (resolved.patchFallback && resolved.patchFallback.url) ||
    resolved.downloadUrl ||
    entry.infoUrl ||
    (entry.versionCheck && entry.versionCheck.infoUrl) ||
    null;

  // Persist the link so `--status` can show it too.
  state.update(currentState, entry.id, { detectedLink: downloadLink });
  state.save(currentState);

  if (changed && latestVersion !== acknowledged) {
    report.available.push({
      name: entry.name,
      version: latestVersion,
      previousVersion: previousDetected,
      note: entry.note || (isManual ? "Manual install required." : "Download/install manually."),
      link: downloadLink,
    });
    alerter.alertVersionAvailable({
      name: entry.name,
      version: latestVersion,
      previousVersion: previousDetected,
      note: entry.note,
    });
  }
}

/**
 * Downloads disabled: check the latest version of a download-mode entry without
 * downloading or delivering. A `direct` entry only has a real version when it
 * has a `versionSource`; without one there is nothing to detect without
 * downloading, so just record the check time (no error).
 */
async function detectInsteadOfDownload(entry, currentState, report) {
  let probe = entry;
  if (entry.source === "direct") {
    const vs = entry.versionSource;
    if (!vs || !vs.source) {
      logger.info(`${entry.name}: no version source configured; nothing to check while downloads are disabled.`);
      state.update(currentState, entry.id, { lastCheckedAt: new Date().toISOString() });
      state.save(currentState);
      return;
    }
    probe = Object.assign({}, entry, vs, { id: entry.id, name: entry.name });
  }
  probe = Object.assign({}, probe, { versionOnly: true });
  await detectVersion(probe, currentState, report, { versionOnly: true });
}

/**
 * Process a single software entry, routing by mode (detect vs download).
 */
async function processEntry(entry, config, currentState, report) {
  const mode = resolveMode(entry);

  // Detect-only: manual entries and detect sources (e.g. scrape).
  if (mode === "detect") {
    await detectVersion(entry, currentState, report);
    return;
  }

  // Downloads disabled: version check only, nothing downloaded or delivered.
  if (!isDownloadsEnabled(config)) {
    await detectInsteadOfDownload(entry, currentState, report);
    return;
  }

  // Download mode.
  const source = SOURCES[entry.source];
  if (!source) {
    const msg = `Unknown source "${entry.source}" for ${entry.id}. Skipping.`;
    logger.error(msg);
    report.errors.push(msg);
    return;
  }

  logger.info(`Checking ${entry.name} (${entry.repo || entry.source})...`);

  let latest;
  try {
    latest = await source.resolveLatest(entry);
  } catch (err) {
    const msg = `Failed to resolve latest for ${entry.name}: ${err.message}`;
    logger.error(msg);
    report.errors.push(msg);
    return;
  }

  const previous = state.get(currentState, entry.id);
  const previousVersion = previous ? previous.fetchedVersion : null;
  const previousFingerprint = previous ? previous.fingerprint : null;
  const nowIso = new Date().toISOString();

  const useFingerprint = latest.versionStrategy === "content-hash";

  // Never-downgrade guard for a real version resolved via `versionSource` on a
  // direct (content-hash) entry. The download decision stays purely fingerprint-
  // driven (see `isNew` below); this only clamps the version STRING used for
  // display/state/filename/Nexus so a stale feed can't relabel a newer fetched
  // version with an older number (e.g. 2.37.9 -> 2.37.8). Non-realVersion direct
  // entries (date fallback) and versioned sources are untouched here.
  if (
    useFingerprint &&
    latest.realVersion &&
    previousVersion &&
    isComparableSemver(previousVersion) &&
    compareSemver(latest.version, previousVersion) < 0
  ) {
    logger.info(
      `${entry.name}: resolved ${latest.version} is older than fetched ${previousVersion}; ` +
        `keeping the newer version label (no downgrade). Change detection is unaffected.`
    );
    latest.version = previousVersion;
  }

  logger.info(
    `${entry.name}: latest = ${latest.version}` +
      (useFingerprint ? " (change-tracked)" : "") +
      ` | last fetched = ${previousVersion || "none"}`
  );

  state.update(currentState, entry.id, {
    lastCheckedAt: nowIso,
    latestVersion: latest.version,
    latestReleaseUrl: latest.releaseUrl,
    latestPublishedAt: latest.publishedAt,
    latestFingerprint: latest.fingerprint || null,
  });

  let isNew;
  if (useFingerprint) {
    // content-hash sources (direct): no real version, compare fingerprint.
    const haveState = previous && previous.fetchedVersion;
    isNew = !haveState || previousFingerprint !== latest.fingerprint;
  } else if (!previousVersion) {
    // Nothing fetched yet — anything is new.
    isNew = true;
  } else {
    // Versioned source: only treat as new if strictly NEWER by semantic
    // version, so we always keep the true latest and never downgrade when a
    // vendor publishes an older line's point release after a newer one
    // (e.g. v24.2 today, v23.5 tomorrow).
    const cmp = compareSemver(latest.version, previousVersion);
    if (cmp > 0) {
      isNew = true;
    } else {
      isNew = false;
      if (cmp < 0) {
        logger.info(
          `${entry.name}: resolved ${latest.version} is older than fetched ${previousVersion}; ` +
            `keeping the newer version (no downgrade).`
        );
      }
    }
  }

  if (!isNew) {
    logger.info(`${entry.name} is already up to date (${previousVersion || latest.version}). No download needed.`);
    report.upToDate.push({ name: entry.name, version: previousVersion || latest.version });

    // Refresh the DISPLAYED/persisted version even on a no-change cycle for
    // `versionSource` direct entries whose stored label is a stale DATE (e.g. a
    // real semver now resolves but the fingerprint is unchanged, so we don't
    // re-download). `latestVersion` was already written above with the (now
    // un-clamped) real version; here we flip the stored `fetchedVersion` and
    // keep the delivered filename label consistent. This touches NEITHER the
    // fingerprint NOR `isNew` — change detection stays fingerprint-driven.
    if (latest.realVersion && previous && previous.fetchedVersion !== latest.version) {
      state.update(currentState, entry.id, {
        fetchedVersion: latest.version,
        assetName: template.appendVersion(
          previous.assetName || latest.assetName,
          latest.version,
          entry.versionSeparator || "_"
        ),
      });
    }

    state.save(currentState);
    return;
  }

  // New version -> stage the download once, then ship to all destinations.
  logger.info(`New version detected for ${entry.name}: ${latest.version}. Downloading...`);

  let staged;
  try {
    staged = await downloader.stageAsset(latest.assetName, latest.downloadUrl);
  } catch (err) {
    const msg = `Download failed for ${entry.name} ${latest.version}: ${err.message}`;
    logger.error(msg);
    report.errors.push(msg);
    state.save(currentState);
    return;
  }

  const sizeMb = (staged.bytes / (1024 * 1024)).toFixed(2);
  logger.success(`Downloaded ${entry.name} ${latest.version} (${sizeMb} MB). Delivering...`);

  // Always append the version to the delivered filename. The helper is a no-op
  // when the filename already contains the version (e.g. Firefox-Setup-156.0.exe),
  // so this only adds a suffix to version-less installers like
  // AmazonSSMAgentSetup.exe. Override the separator per entry with
  // "versionSeparator" (default "_").
  const deliveredName = template.appendVersion(
    latest.assetName,
    latest.version,
    entry.versionSeparator || "_"
  );

  const artifact = {
    app: entry.id,
    nexusApp: entry.nexusApp || entry.id,
    version: latest.version,
    assetName: deliveredName,
    stagedPath: staged.stagedPath,
  };

  let deliveries = [];
  try {
    deliveries = await destinations.deliverAll(config, artifact);
  } finally {
    downloader.cleanupStaged(staged.stagedPath);
  }

  const anyOk = deliveries.some((d) => d.ok);
  deliveries.filter((d) => !d.ok).forEach((d) =>
    report.errors.push(`${entry.name}: delivery to ${d.label || d.type} failed — ${d.error}`)
  );

  // Only record the version as fetched if at least one destination succeeded,
  // so a failed delivery is retried next run.
  if (anyOk) {
    state.update(currentState, entry.id, {
      fetchedVersion: latest.version,
      fetchedAt: nowIso,
      assetName: deliveredName,
      fingerprint: latest.fingerprint || null,
      deliveries: deliveries.filter((d) => d.ok).map((d) => ({ type: d.type, label: d.label || d.type, location: d.location })),
    });
    report.downloaded.push({
      name: entry.name,
      version: latest.version,
      previousVersion,
      deliveries,
    });
    alerter.alertNewVersion({
      name: entry.name,
      version: latest.version,
      previousVersion,
      filePath: (deliveries.find((d) => d.ok) || {}).location || "(delivered)",
    });
  } else {
    logger.error(`${entry.name}: all destinations failed; will retry next run.`);
  }

  state.save(currentState);
}

// Single in-process run lock. Only one fetch cycle may run at a time, no matter
// how it's triggered (the scheduler, a UI "Run check now", or --once). Without
// this, two overlapping cycles stage the same asset into the shared staging dir
// and collide on the .part -> final rename (ENOENT).
let runInProgress = false;

/** True while a fetch cycle is running. Used by the API to reject overlaps. */
function isRunning() {
  return runInProgress;
}

/**
 * Run one full check cycle across all enabled software entries.
 *
 * Guarded by a single run lock: if a cycle is already running, this returns a
 * sentinel report ({ skipped: true }) instead of starting a second, overlapping
 * cycle. Callers that care can check `report.skipped`.
 */
async function runOnce() {
  if (runInProgress) {
    logger.warn("A fetch cycle is already running; skipping this trigger.");
    return {
      skipped: true,
      startedAt: new Date().toISOString(),
      downloaded: [],
      available: [],
      upToDate: [],
      errors: [],
    };
  }
  runInProgress = true;
  try {
    return await runCycle();
  } finally {
    runInProgress = false;
  }
}

/**
 * The actual cycle body (always invoked through runOnce's lock).
 */
async function runCycle() {
  logger.info("=== Software fetch cycle started ===");
  const config = loadConfig();
  const currentState = state.load();

  const report = {
    startedAt: new Date().toISOString(),
    destinations: destinations.describe(config),
    downloaded: [], // { name, version, deliveries: [{type, ok, location, link, error}] }
    available: [], // detect-only/manual: { name, version, previousVersion, note }
    upToDate: [], // { name, version }
    errors: [], // strings
  };

  if (!isDownloadsEnabled(config)) {
    report.downloadsDisabled = true;
    logger.info("Software downloads are disabled; checking versions only.");
  }

  // Process every entry EXCEPT explicitly disabled non-manual download entries.
  // Manual entries and detect-only entries are always processed (they don't
  // download), so `enabled:false` on them still allows version detection.
  const entries = (config.software || []).filter((e) => {
    const mode = resolveMode(e);
    if (mode === "detect") return true; // manual + scrape/detect: always check
    return e.enabled !== false; // download entries respect enabled flag
  });

  if (entries.length === 0) {
    logger.warn("No software entries to process in config.");
  }

  for (const entry of entries) {
    try {
      await processEntry(entry, config, currentState, report);
    } catch (err) {
      const msg = `Unexpected error processing ${entry.name}: ${err.message}`;
      logger.error(msg);
      report.errors.push(msg);
    }
  }

  // Drop state for software that is no longer in the config (renamed/removed
  // entries). Uses ALL configured ids, including disabled ones, so a disabled
  // entry keeps its history. No-op when the config has no software entries.
  try {
    const removed = state.prune(
      currentState,
      (config.software || []).map((e) => e && e.id).filter(Boolean)
    );
    if (removed.length > 0) {
      for (const key of removed) {
        logger.info(`State: removed orphaned entry "${key}" (no matching software id in config).`);
      }
      state.save(currentState);
    }
  } catch (err) {
    logger.warn(`State prune skipped: ${err.message}`);
  }

  logger.info(
    `Cycle summary: ${report.downloaded.length} downloaded, ` +
      `${report.available.length} update(s) available (manual), ` +
      `${report.upToDate.length} up-to-date, ${report.errors.length} error(s).`
  );

  // Apply Nexus retention/cleanup (deletes superseded, aged-out versions).
  // No-op unless a nexus destination has retention.enabled = true.
  try {
    const purge = await destinations.purgeRetention(config);
    report.purge = purge;
    for (const p of purge) {
      if (!p.ok) report.errors.push(`Nexus retention on ${p.repo}: ${p.error}`);
    }
  } catch (err) {
    logger.error(`Retention error: ${err.message}`);
    report.errors.push(`Retention error: ${err.message}`);
  }

  // Run the SPOCC dependency audit over the Nexus-delivered software. This runs
  // daily as part of the fetch cycle so the audit always reflects the versions
  // currently in Nexus. Failures are non-fatal — recorded in the report.
  if (!spoccAudit.isEnabled(config)) {
    logger.info("SPOCC auditing is disabled; skipping the audit.");
  } else {
    try {
      const audit = await spoccAudit.runAudit();
      report.spoccAudit = audit;
    } catch (err) {
      logger.error(`SPOCC audit error: ${err.message}`);
      report.errors.push(`SPOCC audit error: ${err.message}`);
    }
  }

  // Email the run summary (or write it to logs/last-report.txt if SMTP unset).
  try {
    await emailer.sendRunSummary(config, report);
  } catch (err) {
    logger.error(`Emailer error: ${err.message}`);
  }

  logger.info("=== Software fetch cycle finished ===");
  return report;
}

/**
 * Run only the Nexus retention/cleanup pass (no fetching). Used by `--purge`.
 * Pass { dryRun: true } to force a dry run regardless of the config value.
 */
// The summary of the most recent retention pass (from any trigger: the
// scheduled purge job, --purge, or the UI). The dashboard reads this via
// getLastPurge() so a daemon-scheduled run is reflected in the status payload,
// not just purges that went through the server's own HTTP handler (AC §5).
let lastPurgeSummary = null;

/** The last retention pass summary, or null if none has run this process. */
function getLastPurge() {
  return lastPurgeSummary;
}

async function purgeOnce(opts = {}) {
  logger.info("=== Nexus retention pass started ===");
  const startedAt = new Date().toISOString();
  const config = loadConfig();

  if (opts.dryRun) {
    // Force dry-run on every nexus destination for this invocation.
    for (const d of config.destinations || []) {
      if (d.type === "nexus" && d.retention) d.retention.dryRun = true;
    }
  }

  // On demand (CLI/UI), force retention to run for any nexus destination with a
  // retention block, even if retention.enabled is false — the explicit request
  // is the opt-in. (The automatic pass in runOnce still respects `enabled`.)
  const results = await destinations.purgeRetention(config, { force: true });
  if (results.length === 0) {
    logger.warn(
      "No Nexus destination with a retention block found; nothing to purge. " +
        "Add a retention block under the nexus destination in config/software.json."
    );
  }
  // Record a compact summary of this pass (incl. the per-app rules) so the
  // dashboard can show the last scheduled run.
  lastPurgeSummary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    ok: results.every((r) => r.ok !== false),
    noop: results.length === 0,
    destinations: results.map((r) => ({
      repo: r.repo || null,
      ok: r.ok !== false,
      dryRun: !!r.dryRun,
      scanned: r.scanned || 0,
      deleted: r.deleted || 0,
      keptRecent: r.keptRecent || 0,
      tooNew: r.tooNew || 0,
      errors: Array.isArray(r.errors) ? r.errors.length : r.ok === false ? 1 : 0,
      rules: Array.isArray(r.rules) ? r.rules : [],
    })),
  };
  logger.info("=== Nexus retention pass finished ===");
  return results;
}

/**
 * Print a human-readable status report from tracked state + config.
 */
function printStatus() {
  const config = loadConfig();
  const currentState = state.load();

  console.log("\nSoftware Fetcher — Status");
  console.log("Destinations: " + (destinations.describe(config) || "folder"));
  console.log("-".repeat(70));

  for (const entry of config.software || []) {
    const s = state.get(currentState, entry.id) || {};
    const mode = resolveMode(entry);

    // Patch-set entries (Esri): show patch count + latest patch, not a single
    // "update available" version (alerting is handled per-new-patch at run time).
    if (mode === "detect" && s.esriPatchSet) {
      console.log(`\n${entry.name} [${entry.id}]  (DETECT-ONLY · patch feed)`);
      console.log(`  Source            : ${entry.source}`);
      if (entry.note) console.log(`  Note              : ${entry.note}`);
      console.log(`  Patches tracked   : ${s.patchCount != null ? s.patchCount : "unknown"}`);
      if (s.latestPatch) {
        console.log(
          `  Latest patch      : ${s.latestPatch.name}` +
            (s.latestPatch.qfeId ? ` [${s.latestPatch.qfeId}]` : "") +
            (s.latestPatch.releaseDate ? ` (${s.latestPatch.releaseDate})` : "")
        );
      }
      console.log(`  Last checked at   : ${s.lastCheckedAt || "-"}`);
      continue;
    }

    // Detect-only entries (manual OR detect-mode sources like scrape).
    if (mode === "detect") {
      const kind = entry.source === "manual" ? "MANUAL / not auto-fetched" : "DETECT-ONLY";
      console.log(`\n${entry.name} [${entry.id}]  (${kind})`);
      console.log(`  Source            : ${entry.source}`);
      if (entry.note) console.log(`  Note              : ${entry.note}`);
      console.log(`  Latest available  : ${s.detectedVersion || "unknown"}`);
      console.log(`  Last checked at   : ${s.lastCheckedAt || "-"}`);
      if (s.acknowledgedVersion) {
        console.log(`  Acknowledged ver. : ${s.acknowledgedVersion}`);
      }
      if (s.detectedVersion && s.detectedVersion !== s.acknowledgedVersion) {
        console.log(`  >> UPDATE AVAILABLE: ${s.detectedVersion} (install manually)`);
      }
      continue;
    }

    console.log(`\n${entry.name} [${entry.id}]`);
    console.log(`  Source            : ${entry.source}`);
    console.log(`  Enabled           : ${entry.enabled !== false}`);
    console.log(`  Last fetched ver. : ${s.fetchedVersion || "never"}`);
    console.log(`  Last fetched at   : ${s.fetchedAt || "-"}`);
    console.log(`  Latest known ver. : ${s.latestVersion || "unknown"}`);
    console.log(`  Last checked at   : ${s.lastCheckedAt || "-"}`);
    if (s.deliveries && s.deliveries.length) {
      s.deliveries.forEach((d) =>
        console.log(`  Delivered to      : [${d.type}] ${d.location}`)
      );
    }
    if (s.fetchedVersion && s.latestVersion && s.fetchedVersion !== s.latestVersion) {
      console.log(`  >> UPDATE AVAILABLE: ${s.fetchedVersion} -> ${s.latestVersion}`);
    }
  }
  console.log("");
}

module.exports = { runOnce, purgeOnce, printStatus, loadConfig, isRunning, getLastPurge, resolveMode, isDownloadsEnabled, isComparableSemver };
