"use strict";

// SPOCC dependency audit for the software the fetcher delivers to Nexus.
//
// SPOCC (the NGA software-approval system) audits npm dependencies declared in
// a package.json, keyed by a per-dependency "swid" (software ID). The installers
// this fetcher ships to Nexus are not npm packages, so we bridge the gap:
// each Nexus-delivered app becomes a synthetic "dependency" (name -> fetched
// version) plus a swapids entry (name -> swid), written to a temporary
// package.json that @Enterprise-GIS/spocc-check can consume.
//
// The audit runs in SIMULATED mode (isSimulated = true), which uses spocc's
// built-in canned data and needs no SPOCC_API_TOKEN and no network access —
// the real SPOCC API is only reachable from within SBU or GitLab pipelines.
// Set the app's real swid in config/software.json before running against the
// live API in those environments.

const fs = require("fs");
const os = require("os");
const path = require("path");

const logger = require("./logger");
const state = require("./state");

let SPOCC = null;
try {
  SPOCC = require("@Enterprise-GIS/spocc-check");
} catch (_) {
  SPOCC = null;
}

// Persisted audit results, alongside the fetcher's versions.json.
const AUDIT_DIR = path.join(__dirname, "..", "state");
const AUDIT_FILE = path.join(AUDIT_DIR, "spocc-audit.json");

// Run in simulated mode by default (canned SPOCC data, no token, no network).
// Set SPOCC_SIMULATED=false (and provide SPOCC_API_TOKEN) to hit the real API
// from an environment that can reach it (SBU / GitLab pipeline).
function isSimulated() {
  return String(process.env.SPOCC_SIMULATED || "true").toLowerCase() !== "false";
}

// Whether SPOCC auditing is enabled. Env SPOCC_ENABLED (true/false/1/0) wins
// over config `spocc.enabled`; absent in both means enabled (default).
function isEnabled(config) {
  const raw = process.env.SPOCC_ENABLED;
  if (raw !== undefined && String(raw).trim() !== "") {
    const v = String(raw).trim().toLowerCase();
    if (v === "false" || v === "0") return false;
    if (v === "true" || v === "1") return true;
  }
  const cfg = config && config.spocc;
  return !(cfg && cfg.enabled === false);
}

/**
 * Load the last audit result. Shape:
 * {
 *   lastRunAt: "2026-09-24T...Z",
 *   simulated: true,
 *   apps: [
 *     { id, name, version, swid, spoccName, approvalStatus,
 *       disapprovalReason, approvedVersions, isLatestVersionUsed }
 *   ],
 *   appSummaries: [
 *     { appId, name, spoccName, swid, approvedVersion, approvedVersions,
 *       recentDisapproved: [{ version, reason }], fetchedVersions,
 *       latestFetched, versionsExceedingApproved, aheadOfApproved }
 *   ]
 * }
 * Returns null when no audit has run yet.
 */
function loadAudit() {
  try {
    if (!fs.existsSync(AUDIT_FILE)) return null;  // nosemgrep: eslint.detect-non-literal-fs-filename
    const raw = fs.readFileSync(AUDIT_FILE, "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
    return raw.trim() ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function saveAudit(result) {
  if (!fs.existsSync(AUDIT_DIR)) fs.mkdirSync(AUDIT_DIR, { recursive: true });  // nosemgrep: eslint.detect-non-literal-fs-filename
  fs.writeFileSync(AUDIT_FILE, JSON.stringify(result, null, 2), "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
}

/**
 * Fallback collector (no live Nexus query): one entry per config app that has
 * a Nexus delivery recorded in state, at its single tracked fetchedVersion.
 * Used when the Nexus repo can't be listed (e.g. simulated mode / no network).
 * Each becomes { id, name, depName, swid, version }.
 */
function collectTrackedNexusApps(config, st) {
  const apps = [];
  for (const entry of config.software || []) {
    const s = state.get(st, entry.id) || {};
    const deliveries = s.deliveries || [];
    const hasNexus = deliveries.some((d) => d.type === "nexus");
    if (!hasNexus) continue;
    if (!s.fetchedVersion) continue;

    apps.push({
      id: entry.id,
      name: entry.name,
      depName: entry.nexusApp || entry.id,
      swid: entry.swid ? String(entry.swid) : null,
      version: s.fetchedVersion,
    });
  }
  return apps;
}

/**
 * Extract a version string from a component path's filename when the layout has
 * no explicit <version> segment (e.g. "${prefix}/${app}/${file}"). Pulls the
 * first x.y[.z...] sequence out of the installer filename. Returns null if none.
 */
function versionFromFilename(filename) {
  if (!filename) return null;
  const m = String(filename).match(/(\d+(?:\.\d+)+)/);
  return m ? m[1] : null;
}

/**
 * Enumerate EVERY version of each app actually present in the Nexus repo (not
 * just the one the fetcher last tracked). Lists all components, groups them by
 * app folder, and derives a version per component from the layout's <version>
 * segment or, failing that, the installer filename.
 *
 * Returns one entry per (app, version):
 *   { id, name, depName, swid, version, nexusPath }
 * `id`/`name`/`swid` come from the matching config entry (joined by the Nexus
 * app folder); unmatched folders still get audited using the folder as name.
 *
 * Throws if Nexus can't be reached/listed, so the caller can fall back.
 */
async function collectNexusVersions(config) {
  const nexus = require("./destinations/nexus");
  const dest = (config.destinations || []).find(
    (d) => d.type === "nexus" && d.enabled !== false
  );
  if (!dest) throw new Error("No enabled Nexus destination to audit.");

  const { baseUrl, auth } = nexus.resolveNexusConnection(dest);
  if (!baseUrl) throw new Error("Nexus base URL not configured (NEXUS_URL).");
  if (!dest.repo) throw new Error('Nexus destination is missing "repo".');

  // Map each configured app's Nexus folder -> its config metadata, so we can
  // join Nexus contents back to id/name/swid.
  const byFolder = new Map();
  for (const entry of config.software || []) {
    const folder = entry.nexusApp || entry.id;
    byFolder.set(folder, {
      id: entry.id,
      name: entry.name,
      depName: folder,
      swid: entry.swid ? String(entry.swid) : null,
    });
  }

  const components = await nexus.listComponents(baseUrl, dest.repo, auth);

  const entries = [];
  const seen = new Set(); // de-dupe by app+version
  for (const c of components) {
    const folder = nexus.appGroupOf(c, dest.prefix);
    const meta = byFolder.get(folder) || {
      id: folder,
      name: folder,
      depName: folder,
      swid: null,
    };

    // Prefer the explicit <version> path segment; else parse the filename.
    const assets = Array.isArray(c.assets) ? c.assets : [];
    const assetPath = (c.name || (assets[0] && assets[0].path) || "");
    const fileName = assetPath.split("/").filter(Boolean).pop() || "";
    const version =
      nexus.versionOf(c, dest.prefix) || versionFromFilename(fileName);

    if (!version) continue; // can't audit a version we can't identify

    const key = `${meta.depName}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);

    entries.push({
      id: meta.id,
      name: meta.name,
      depName: meta.depName,
      swid: meta.swid,
      version,
      nexusPath: assetPath || null,
    });
  }

  return entries;
}

/**
 * Build one or more synthetic package.json objects that spocc-check can audit.
 *
 * A package.json `dependencies` object is keyed by name, so it can hold only
 * ONE version per app. To audit multiple versions of the same app (e.g. four
 * Firefox versions in Nexus), we spread versions across multiple files: file[0]
 * gets each app's 1st version, file[1] each app's 2nd version, and so on. The
 * number of files equals the largest per-app version count. Each file also
 * carries the matching `swapids` for the apps it includes.
 *
 * @param {Array} entries  one item per (app, version): { depName, version, swid }
 * @returns {Array<object>} synthetic package.json objects
 */
function buildSyntheticPackageJsons(entries) {
  // Group versions by dependency name.
  const byDep = new Map();
  for (const e of entries) {
    if (!byDep.has(e.depName)) byDep.set(e.depName, []);
    byDep.get(e.depName).push(e);
  }

  const maxVersions = Math.max(0, ...Array.from(byDep.values(), (v) => v.length));
  const files = [];
  for (let slot = 0; slot < maxVersions; slot++) {
    const dependencies = {};
    const swapids = {};
    for (const [depName, versions] of byDep) {
      const e = versions[slot];
      if (!e) continue; // this app has fewer versions than this slot
      dependencies[depName] = e.version;
      if (e.swid) swapids[depName] = e.swid;
    }
    if (Object.keys(dependencies).length === 0) continue;
    files.push({
      name: `software-fetcher-nexus-inventory-${slot + 1}`,
      version: "1.0.0",
      description:
        "Synthetic inventory of Nexus-delivered installers (version slot " +
        (slot + 1) +
        "), generated for a SPOCC dependency audit.",
      dependencies,
      swapids,
    });
  }
  return files;
}

// Single in-process audit lock so overlapping triggers (scheduler + UI) can't
// both run at once.
let auditInProgress = false;

/** True while a SPOCC audit is running. Used by the API to reject overlaps. */
function isAuditing() {
  return auditInProgress;
}

/**
 * Run a SPOCC audit over the currently Nexus-delivered software and persist the
 * result to state/spocc-audit.json. Returns the saved result object.
 *
 * Never throws for an empty inventory or a missing package: it records a result
 * with an explanatory note so the UI can show *something*. It DOES surface a
 * real failure (spocc call rejected) by throwing, so callers can log it.
 */
async function runAudit() {
  // Defense in depth: callers check isEnabled too, but never reach SPOCC when off.
  if (!isEnabled(require("./fetcher").loadConfig())) {
    throw new Error("SPOCC auditing is disabled");
  }
  if (auditInProgress) {
    logger.warn("A SPOCC audit is already running; skipping this trigger.");
    return loadAudit() || { lastRunAt: null, simulated: isSimulated(), apps: [], appSummaries: [], note: "skipped (already running)" };
  }
  auditInProgress = true;

  const fetcher = require("./fetcher");
  let tmpDir = null;
  try {
    logger.info("=== SPOCC audit started ===");

    if (!SPOCC) {
      const note =
        "@Enterprise-GIS/spocc-check is not installed. Run `npm install` in packages/fetcher.";
      logger.error(`SPOCC audit: ${note}`);
      const result = { lastRunAt: new Date().toISOString(), simulated: isSimulated(), apps: [], appSummaries: [], note };
      saveAudit(result);
      return result;
    }

    const config = fetcher.loadConfig();
    const st = state.load();

    // Enumerate EVERY version of each app actually in Nexus (so e.g. four
    // Firefox versions each get their own status). Fall back to the single
    // tracked version per app when the repo can't be listed (simulated mode,
    // no network, or Nexus unreachable).
    let entries;
    try {
      entries = await collectNexusVersions(config);
      logger.info(`SPOCC audit: found ${entries.length} app-version(s) in Nexus.`);
    } catch (err) {
      logger.warn(
        `SPOCC audit: could not list Nexus versions (${err.message}); ` +
          "falling back to tracked versions from state."
      );
      entries = collectTrackedNexusApps(config, st);
    }

    if (entries.length === 0) {
      const note = "No software with a Nexus delivery to audit yet. Run a fetch cycle first.";
      logger.warn(`SPOCC audit: ${note}`);
      const result = { lastRunAt: new Date().toISOString(), simulated: isSimulated(), apps: [], appSummaries: [], note };
      saveAudit(result);
      return result;
    }

    // Build one synthetic package.json per version-slot (so repeated apps get
    // audited at every version), and write them all to a temp dir.
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spocc-audit-"));
    const pkgs = buildSyntheticPackageJsons(entries);
    const pkgPaths = pkgs.map((pkg, i) => {
      const p = path.join(tmpDir, `package-${i + 1}.json`);
      fs.writeFileSync(p, JSON.stringify(pkg, null, 2), "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
      return p;
    });

    const simulated = isSimulated();
    const token = process.env.SPOCC_API_TOKEN || "";
    const appCount = new Set(entries.map((e) => e.depName)).size;
    logger.info(
      `SPOCC audit: auditing ${entries.length} version(s) across ${appCount} app(s) ` +
        `(${pkgPaths.length} inventory file(s))` +
        (simulated ? " in simulated mode (canned data, no token)." : " against the live SPOCC API.")
    );

    // ExecuteSPOCCCheck(packageJsonPaths[], includeDevDependencies, token, isSimulated)
    // We only put apps under "dependencies", so includeDevDependencies=false.
    const spoccResults = await SPOCC.ExecuteSPOCCCheck(pkgPaths, false, token, simulated);

    const auditedApps = mapResults(spoccResults, entries);
    const appSummaries = deriveAppSummaries(auditedApps);
    const result = {
      lastRunAt: new Date().toISOString(),
      simulated,
      apps: auditedApps,
      appSummaries,
      note: null,
    };
    saveAudit(result);

    const approved = auditedApps.filter((a) => a.approvalStatus === "approved").length;
    const disapproved = auditedApps.filter((a) => a.approvalStatus === "disapproved").length;
    logger.success(
      `SPOCC audit finished: ${auditedApps.length} audited, ${approved} approved, ${disapproved} disapproved.`
    );
    logger.info("=== SPOCC audit finished ===");
    return result;
  } finally {
    // Best-effort temp cleanup.
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (_) {
        /* ignore */
      }
    }
    auditInProgress = false;
  }
}

/**
 * Flatten spocc-check's nested result shape into one row per audited app,
 * joined back to our app metadata (id, name) by dependency name.
 *
 * spocc-check returns, per package.json:
 *   { projectName, projectVersion, lastChecked,
 *     spoccResults: [ { type, results: [ { dependencyName, version, swid,
 *       spoccName, approvalStatus, disapprovalReason, approvedVersions,
 *       isLatestVersionUsed } ] } ] }
 */
function mapResults(spoccResults, entries) {
  // Join SPOCC results back to our metadata by dependency name + version, so
  // each audited version maps to the right (app, version) entry. Fall back to a
  // name-only match when a version isn't echoed back.
  const byDepVersion = new Map();
  const byDep = new Map();
  for (const e of entries) {
    byDepVersion.set(`${e.depName}@${e.version}`, e);
    if (!byDep.has(e.depName)) byDep.set(e.depName, e);
  }

  // Flatten every dependency result across all package.json files + dep types.
  const flat = [];
  for (const file of spoccResults || []) {
    for (const group of file.spoccResults || []) {
      for (const r of group.results || []) {
        flat.push(r);
      }
    }
  }

  const rows = [];
  const rowKeys = new Set(); // de-dupe identical (dep, version) results
  for (const r of flat) {
    const version = r.version || null;
    const meta =
      byDepVersion.get(`${r.dependencyName}@${version}`) ||
      byDep.get(r.dependencyName) ||
      null;

    const rowVersion = version || (meta ? meta.version : null);
    const dedupeKey = `${r.dependencyName}@${rowVersion}`;
    if (rowKeys.has(dedupeKey)) continue;
    rowKeys.add(dedupeKey);

    rows.push({
      // Unique per (app, version) so the UI can key and show each version row.
      id: meta ? `${meta.id}@${rowVersion}` : dedupeKey,
      appId: meta ? meta.id : r.dependencyName,
      name: meta ? meta.name : r.dependencyName,
      depName: r.dependencyName,
      version: rowVersion,
      swid: r.swid || (meta ? meta.swid : null) || null,
      spoccName: r.spoccName || null,
      approvalStatus: r.approvalStatus || "unknown",
      disapprovalReason: r.disapprovalReason || null,
      // spocc joins approved versions into a comma-separated string; normalize
      // to an array for the UI (empty when none / not applicable).
      approvedVersions:
        typeof r.approvedVersions === "string" && r.approvedVersions.trim()
          ? r.approvedVersions.split(",").map((v) => v.trim()).filter(Boolean)
          : Array.isArray(r.approvedVersions)
            ? r.approvedVersions
            : [],
      isLatestVersionUsed: !!r.isLatestVersionUsed,
    });
  }

  // Sort by app name, then version within an app, so an app's versions group
  // together in the UI.
  const { compareSemver } = require("./sources/json-feed");
  rows.sort((a, b) => {
    const n = a.name.localeCompare(b.name);
    if (n !== 0) return n;
    return compareSemver(b.version || "", a.version || ""); // newest first
  });
  return rows;
}

/**
 * Build one per-app summary from the flat per-(app,version) audit rows, so the
 * UI can show — at a glance, per app — the newest APPROVED version, the last
 * 1-2 DISAPPROVED versions (with reason), any FETCHED version that EXCEEDS the
 * approved one, and whether the latest fetched version is AHEAD of SPOCC.
 *
 * Pure + additive: it reads rows (newest-first within an app, as mapResults
 * leaves them) and never mutates them. Every semver comparison is guarded by
 * isComparableSemver on BOTH operands, so non-semver labels (dates like
 * "2026-09-09", "latest", installer filenames, "unknown") can never throw or
 * mis-rank — they are simply excluded from the max/exceeds math.
 *
 * @param {Array} rows  mapResults() output: one row per (app, version)
 * @returns {Array} one summary per appId (grouped like the frontend does)
 */
function deriveAppSummaries(rows) {
  const { compareSemver } = require("./sources/json-feed");
  const { isComparableSemver } = require("./fetcher");

  // Group by the same key order the frontend uses (appId -> depName -> name),
  // preserving the rows' existing newest-first order within each app.
  const groups = new Map();
  for (const r of rows || []) {
    const key = r.appId || r.depName || r.name;
    if (!groups.has(key)) {
      groups.set(key, {
        appId: key,
        name: r.name || key,
        spoccName: r.spoccName || null,
        swid: r.swid || null,
        versions: [],
      });
    }
    groups.get(key).versions.push(r);
  }

  const summaries = [];
  for (const g of groups.values()) {
    // Union of approved versions across the app's rows (pass-through; each row
    // already carries the app's approvedVersions, but rows can differ, so union
    // and de-dupe while preserving first-seen order).
    const approvedVersions = [];
    const approvedSeen = new Set();
    for (const v of g.versions) {
      for (const av of v.approvedVersions || []) {
        if (!approvedSeen.has(av)) {
          approvedSeen.add(av);
          approvedVersions.push(av);
        }
      }
    }

    // Newest approved version = max comparable member (null if none comparable).
    let approvedVersion = null;
    for (const av of approvedVersions) {
      if (!isComparableSemver(av)) continue;
      if (approvedVersion === null || compareSemver(av, approvedVersion) > 0) {
        approvedVersion = av;
      }
    }

    // Last 1-2 disapproved versions (rows are already newest-first).
    const recentDisapproved = g.versions
      .filter((v) => v.approvalStatus === "disapproved")
      .slice(0, 2)
      .map((v) => ({ version: v.version, reason: v.disapprovalReason || null }));

    // Every audited version for this app, newest-first, de-duped.
    const fetchedVersions = [];
    const fetchedSeen = new Set();
    for (const v of g.versions) {
      if (v.version == null) continue;
      if (fetchedSeen.has(v.version)) continue;
      fetchedSeen.add(v.version);
      fetchedVersions.push(v.version);
    }
    const latestFetched = fetchedVersions.length ? fetchedVersions[0] : null;

    // Fetched versions strictly greater than the approved version (guarded;
    // empty when approvedVersion is null or nothing comparable exceeds it).
    const versionsExceedingApproved = [];
    if (approvedVersion !== null) {
      for (const f of fetchedVersions) {
        if (!isComparableSemver(f)) continue;
        if (compareSemver(f, approvedVersion) > 0) {
          versionsExceedingApproved.push(f);
        }
      }
    }

    const aheadOfApproved =
      approvedVersion !== null && versionsExceedingApproved.length > 0;

    summaries.push({
      appId: g.appId,
      name: g.name,
      spoccName: g.spoccName,
      swid: g.swid,
      approvedVersion,
      approvedVersions,
      recentDisapproved,
      fetchedVersions,
      latestFetched,
      versionsExceedingApproved,
      aheadOfApproved,
    });
  }

  return summaries;
}

module.exports = { runAudit, loadAudit, isEnabled, isAuditing, deriveAppSummaries, auditFile: AUDIT_FILE };
