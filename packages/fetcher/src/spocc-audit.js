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

/**
 * Load the last audit result. Shape:
 * {
 *   lastRunAt: "2026-09-24T...Z",
 *   simulated: true,
 *   apps: [
 *     { id, name, version, swid, spoccName, approvalStatus,
 *       disapprovalReason, approvedVersions, isLatestVersionUsed }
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
 * Collect the apps to audit: config entries that currently have a Nexus
 * delivery recorded in state. Each becomes { id, name, swid, version }.
 * Apps without a Nexus delivery (folder-only, detect-only, manual, or never
 * fetched) are skipped — the audit is about "software in Nexus".
 */
function collectNexusApps(config, st) {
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
      // The dependency name spocc sees. Use the Nexus app slug so it is stable
      // and meaningful; fall back to the entry id.
      depName: entry.nexusApp || entry.id,
      swid: entry.swid ? String(entry.swid) : null,
      version: s.fetchedVersion,
    });
  }
  return apps;
}

/**
 * Build a synthetic package.json object that spocc-check can audit:
 *   dependencies: { <depName>: <version> }
 *   swapids:      { <depName>: <swid> }   (only for apps that have a swid)
 */
function buildSyntheticPackageJson(apps) {
  const dependencies = {};
  const swapids = {};
  for (const app of apps) {
    dependencies[app.depName] = app.version;
    if (app.swid) swapids[app.depName] = app.swid;
  }
  return {
    name: "software-fetcher-nexus-inventory",
    version: "1.0.0",
    description:
      "Synthetic inventory of Nexus-delivered installers, generated for a SPOCC dependency audit.",
    dependencies,
    swapids,
  };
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
  if (auditInProgress) {
    logger.warn("A SPOCC audit is already running; skipping this trigger.");
    return loadAudit() || { lastRunAt: null, simulated: isSimulated(), apps: [], note: "skipped (already running)" };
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
      const result = { lastRunAt: new Date().toISOString(), simulated: isSimulated(), apps: [], note };
      saveAudit(result);
      return result;
    }

    const config = fetcher.loadConfig();
    const st = state.load();
    const apps = collectNexusApps(config, st);

    if (apps.length === 0) {
      const note = "No software with a Nexus delivery to audit yet. Run a fetch cycle first.";
      logger.warn(`SPOCC audit: ${note}`);
      const result = { lastRunAt: new Date().toISOString(), simulated: isSimulated(), apps: [], note };
      saveAudit(result);
      return result;
    }

    // Write the synthetic package.json to a temp dir spocc can read.
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spocc-audit-"));
    const pkgPath = path.join(tmpDir, "package.json");
    const pkg = buildSyntheticPackageJson(apps);
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename

    const simulated = isSimulated();
    const token = process.env.SPOCC_API_TOKEN || "";
    logger.info(
      `SPOCC audit: auditing ${apps.length} Nexus app(s)` +
        (simulated ? " in simulated mode (canned data, no token)." : " against the live SPOCC API.")
    );

    // ExecuteSPOCCCheck(packageJsonPaths[], includeDevDependencies, token, isSimulated)
    // We only put apps under "dependencies", so includeDevDependencies=false.
    const spoccResults = await SPOCC.ExecuteSPOCCCheck([pkgPath], false, token, simulated);

    const auditedApps = mapResults(spoccResults, apps);
    const result = {
      lastRunAt: new Date().toISOString(),
      simulated,
      apps: auditedApps,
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
function mapResults(spoccResults, apps) {
  // Index our app metadata by the dependency name spocc echoes back.
  const byDep = new Map(apps.map((a) => [a.depName, a]));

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
  for (const r of flat) {
    const app = byDep.get(r.dependencyName);
    rows.push({
      id: app ? app.id : r.dependencyName,
      name: app ? app.name : r.dependencyName,
      depName: r.dependencyName,
      version: r.version || (app ? app.version : null),
      swid: r.swid || (app ? app.swid : null) || null,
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

  rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
}

module.exports = { runAudit, loadAudit, isAuditing, auditFile: AUDIT_FILE };
