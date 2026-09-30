"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const fetcher = require("./fetcher");
const state = require("./state");
const spoccAudit = require("./spocc-audit");

// The built React UI lives in packages/frontend/dist. server.js is at
// packages/fetcher/src, so dist is ../../frontend/dist from here.
const UI_DIST_DIR = path.resolve(__dirname, "..", "..", "frontend", "dist");

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

/** True when the frontend has been built (dist/index.html exists). */
function uiIsBuilt() {
  try {
    return fs.existsSync(path.join(UI_DIST_DIR, "index.html"));  // nosemgrep: eslint.detect-non-literal-fs-filename
  } catch (_) {
    return false;
  }
}

/**
 * Serve a static file from the built UI, safely (no path traversal outside
 * dist). Returns true if it handled the request, false if the file wasn't
 * found (so the caller can fall back to the SPA index or a 404).
 */
function serveStaticFile(res, urlPath) {
  // Normalize and confine to UI_DIST_DIR.
  const rel = decodeURIComponent(urlPath.split("?")[0]).replace(/^\/+/, "");
  const full = path.normalize(path.join(UI_DIST_DIR, rel));
  if (!full.startsWith(UI_DIST_DIR)) return false; // traversal attempt
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;  // nosemgrep: eslint.detect-non-literal-fs-filename

  const type = CONTENT_TYPES[path.extname(full).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": type });
  fs.createReadStream(full).pipe(res);  // nosemgrep: eslint.detect-non-literal-fs-filename
  return true;
}

/** Serve the SPA entry (index.html) for client-side routing / the root. */
function serveIndexHtml(res) {
  const indexPath = path.join(UI_DIST_DIR, "index.html");
  const html = fs.readFileSync(indexPath);  // nosemgrep: eslint.detect-non-literal-fs-filename
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

/**
 * Build the dashboard data model from config + tracked state.
 * Classifies each software entry into one of three groups:
 *   - downloaded : auto-fetched (github/direct/json-feed/sourceforge)
 *   - detect     : detect-only sources (scrape) — reported, not downloaded
 *   - manual     : source "manual" — can't auto-download (may still detect)
 *
 * This is the data the React dashboard consumes via GET /api/status.
 */
function buildModel() {
  const config = fetcher.loadConfig();
  const st = state.load();

  // Whether a Nexus destination has retention configured (enables the UI purge
  // button). "enabled" reflects retention.enabled; when false the button can
  // still run an on-demand purge, so we surface both.
  const nexusDest = (config.destinations || []).find(
    (d) => d.type === "nexus" && d.enabled !== false
  );
  const nexusRetention = nexusDest
    ? {
        available: true,
        enabled: !!(nexusDest.retention && nexusDest.retention.enabled),
        repo: nexusDest.repo || null,
        purgeAfter: (nexusDest.retention && nexusDest.retention.purgeAfter) || null,
        keepMinimum:
          nexusDest.retention && Number.isInteger(nexusDest.retention.keepMinimum)
            ? nexusDest.retention.keepMinimum
            : 1,
      }
    : { available: false };

  // The destination types currently enabled in config. The Location column
  // should only reflect these — not stale deliveries left in state from a
  // previous run under a different destination setup.
  const enabledDestTypes = new Set(
    (config.destinations || [])
      .filter((d) => d.enabled !== false)
      .map((d) => d.type)
  );
  // If no destinations are configured at all, the fetcher defaults to folder.
  if (enabledDestTypes.size === 0) enabledDestTypes.add("folder");

  const downloaded = [];
  const detect = [];
  const manual = [];

  for (const entry of config.software || []) {
    const s = state.get(st, entry.id) || {};
    const isManual = entry.source === "manual";
    const isDetect = !isManual && (entry.mode === "detect" || entry.source === "scrape");

    if (isManual) {
      manual.push({
        id: entry.id,
        name: entry.name,
        detectable: !!(entry.versionCheck || s.detectedVersion),
        detectedVersion: s.detectedVersion || null,
        detectedAt: s.detectedAt || null,
        link: s.detectedLink || entry.infoUrl || null,
        lastCheckedAt: s.lastCheckedAt || null,
        note: entry.note || s.note || null,
      });
    } else if (isDetect) {
      detect.push({
        id: entry.id,
        name: entry.name,
        source: entry.source,
        detectedVersion: s.detectedVersion || s.latestVersion || null,
        detectedAt: s.detectedAt || null,
        link: s.detectedLink || null,
        lastCheckedAt: s.lastCheckedAt || null,
        note: entry.note || null,
      });
    } else {
      // Only consider deliveries whose destination is CURRENTLY enabled, so the
      // Location reflects the active config — not a stale delivery from a run
      // under a different destination setup.
      const deliveries = (s.deliveries || []).filter((d) => enabledDestTypes.has(d.type));
      // Prefer the Nexus delivery for display (clickable to the Nexus UI);
      // fall back to a folder delivery, then any remaining enabled delivery.
      const nexusDelivery = deliveries.find((d) => d.type === "nexus");
      const folderDelivery = deliveries.find((d) => d.type === "folder");
      const chosen = nexusDelivery || folderDelivery || deliveries[0] || null;

      // The legacy filePath is a folder location, so only use it when folder is enabled.
      const legacyFolder = enabledDestTypes.has("folder") ? s.filePath || null : null;

      let location = (chosen && chosen.location) || legacyFolder;
      let locationType = chosen ? chosen.type : location ? "folder" : null;
      let locationLink = null;
      if (nexusDelivery) {
        location = nexusDelivery.location;
        locationType = "nexus";
        locationLink = nexusBrowseUrl(nexusDelivery.location);
      }

      downloaded.push({
        id: entry.id,
        name: entry.name,
        source: entry.source,
        fetchedVersion: s.fetchedVersion || null,
        fetchedAt: s.fetchedAt || null,
        latestVersion: s.latestVersion || null,
        lastCheckedAt: s.lastCheckedAt || null,
        location,
        locationType,
        locationLink,
        updateAvailable: !!(
          s.fetchedVersion &&
          s.latestVersion &&
          s.fetchedVersion !== s.latestVersion
        ),
      });
    }
  }

  const collator = (a, b) => a.name.localeCompare(b.name);
  downloaded.sort(collator);
  detect.sort(collator);
  manual.sort(collator);

  // SPOCC dependency audit results (the last audit run over Nexus-delivered
  // software). Null apps/lastRunAt until the first audit has run.
  const audit = spoccAudit.loadAudit();
  const spocc = {
    available: true,
    lastRunAt: audit ? audit.lastRunAt : null,
    simulated: audit ? audit.simulated !== false : true,
    note: audit ? audit.note || null : null,
    apps: audit ? audit.apps || [] : [],
  };

  return {
    generatedAt: new Date().toISOString(),
    destinations: require("./destinations").describe(config),
    counts: {
      downloaded: downloaded.length,
      detect: detect.length,
      manual: manual.length,
      spocc: spocc.apps.length,
    },
    nexusRetention,
    spocc,
    downloaded,
    detect,
    manual,
  };
}

/**
 * Turn a raw Nexus content URL into a Nexus UI "browse" link for the folder
 * that contains the file. Example:
 *   http://host:8081/repository/raw-artifacts/software/nodejs/node.msi
 *   -> http://host:8081/#browse/browse:raw-artifacts:software%2Fnodejs
 * Returns null if the URL doesn't look like a Nexus repository URL.
 */
function nexusBrowseUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const m = u.pathname.match(/^\/repository\/([^/]+)\/(.*)$/);
    if (!m) return null;
    const repo = m[1];
    const objectPath = m[2]; // software/nodejs/node.msi
    const folderPath = objectPath.replace(/\/[^/]*$/, ""); // drop the filename
    if (!folderPath) return `${u.origin}/#browse/browse:${repo}`;
    // Nexus browse route encodes the path with the repo prefix stripped and
    // slashes percent-encoded.
    return `${u.origin}/#browse/browse:${repo}:${encodeURIComponent(folderPath)}`;
  } catch (_) {
    return null;
  }
}

/**
 * Start the JSON API server for the React dashboard.
 *
 * This server is a pure JSON API — the UI is the React app in
 * packages/frontend (run `npm run dev`, which proxies /api here). Routes:
 *   GET  /                -> tiny JSON hint (no HTML dashboard)
 *   GET  /api/status      -> dashboard data model
 *   POST /api/run         -> trigger a fetch cycle (202, or 409 if running)
 *   GET  /api/run-status  -> { running, lastRun }
 *   POST /api/purge       -> trigger Nexus retention purge (?dryRun=1)
 *   GET  /api/purge-status-> { purging, lastPurge }
 */
function serve(port = 8787, host = "127.0.0.1") {
  const logger = require("./logger");

  // Guard so the "Run check" button can't launch overlapping cycles.
  let running = false;
  let lastRun = null; // { startedAt, finishedAt, ok, summary, error }

  // Same guard for the Nexus retention purge.
  let purging = false;
  let lastPurge = null; // { startedAt, finishedAt, ok, dryRun, summary, error }

  // Same guard for the SPOCC dependency audit.
  let auditing = false;
  let lastAudit = null; // { startedAt, finishedAt, ok, summary, error }

  // Summarize purgeOnce()'s per-destination results into UI-friendly totals.
  function summarizePurge(results) {
    const summary = { destinations: results.length, deleted: 0, kept: 0, scanned: 0, errors: 0 };
    let dryRun = false;
    const deletedItems = [];
    for (const r of results) {
      if (r.dryRun) dryRun = true;
      summary.deleted += r.deleted || 0;
      summary.kept += (r.keptRecent || 0) + (r.tooNew || 0);
      summary.scanned += r.scanned || 0;
      summary.errors += r.errors ? r.errors.length : 0;
      if (!r.ok) summary.errors += 1;
      if (Array.isArray(r.deletedItems)) deletedItems.push(...r.deletedItems);
    }
    return { summary, dryRun, deletedItems };
  }

  function sendJson(res, code, obj) {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj, null, 2));
  }

  const server = http.createServer((req, res) => {
    try {
      // Trigger a fetch cycle (one at a time). Reject if a cycle is already
      // running from ANY trigger — this UI, or the background scheduler —
      // using the fetcher's shared run lock, not just this server's flag.
      if (req.url === "/api/run" && req.method === "POST") {
        if (running || fetcher.isRunning()) {
          return sendJson(res, 409, { running: true, message: "A check is already in progress." });
        }
        running = true;
        const startedAt = new Date().toISOString();
        logger.info("Dashboard: manual check triggered.");
        // Run asynchronously; respond immediately so the UI can poll status.
        fetcher
          .runOnce()
          .then((report) => {
            lastRun = {
              startedAt,
              finishedAt: new Date().toISOString(),
              ok: true,
              summary: {
                downloaded: report.downloaded.length,
                available: report.available.length,
                upToDate: report.upToDate.length,
                errors: report.errors.length,
                errorList: report.errors.slice(0, 50),
              },
            };
          })
          .catch((err) => {
            lastRun = { startedAt, finishedAt: new Date().toISOString(), ok: false, error: err.message };
            logger.error(`Dashboard run failed: ${err.message}`);
          })
          .finally(() => {
            running = false;
          });
        return sendJson(res, 202, { started: true, startedAt });
      }

      // Poll whether a run is in progress + the last result. `running` reflects
      // a cycle triggered from ANY source (this UI or the scheduler).
      if (req.url === "/api/run-status") {
        return sendJson(res, 200, { running: running || fetcher.isRunning(), lastRun });
      }

      // Trigger a Nexus retention purge (one at a time). Add ?dryRun=1 to preview.
      if (req.url.split("?")[0] === "/api/purge" && req.method === "POST") {
        if (purging) {
          return sendJson(res, 409, { purging: true, message: "A purge is already in progress." });
        }
        const dryRun = /[?&]dryRun=(1|true)\b/.test(req.url);  // nosemgrep: nodejs_scan.javascript-dos-rule-regex_dos
        purging = true;
        const startedAt = new Date().toISOString();
        logger.info(`Dashboard: manual Nexus purge triggered${dryRun ? " (dry-run)" : ""}.`);
        fetcher
          .purgeOnce({ dryRun })
          .then((results) => {
            const { summary, dryRun: wasDry, deletedItems } = summarizePurge(results);
            lastPurge = {
              startedAt,
              finishedAt: new Date().toISOString(),
              ok: true,
              dryRun: dryRun || wasDry,
              summary,
              deletedItems: deletedItems.slice(0, 200),
              noop: results.length === 0,
            };
          })
          .catch((err) => {
            lastPurge = { startedAt, finishedAt: new Date().toISOString(), ok: false, dryRun, error: err.message };
            logger.error(`Dashboard purge failed: ${err.message}`);
          })
          .finally(() => {
            purging = false;
          });
        return sendJson(res, 202, { started: true, startedAt, dryRun });
      }

      // Poll whether a purge is in progress + the last result.
      if (req.url === "/api/purge-status") {
        return sendJson(res, 200, { purging, lastPurge });
      }

      // Trigger a SPOCC dependency audit (one at a time). Rejected if an audit
      // is already running from ANY trigger (this UI or the scheduler cycle),
      // using the audit module's shared lock, not just this server's flag.
      if (req.url === "/api/spocc/run" && req.method === "POST") {
        if (auditing || spoccAudit.isAuditing()) {
          return sendJson(res, 409, { auditing: true, message: "An audit is already in progress." });
        }
        auditing = true;
        const startedAt = new Date().toISOString();
        logger.info("Dashboard: manual SPOCC audit triggered.");
        spoccAudit
          .runAudit()
          .then((result) => {
            const apps = result.apps || [];
            lastAudit = {
              startedAt,
              finishedAt: new Date().toISOString(),
              ok: true,
              summary: {
                audited: apps.length,
                approved: apps.filter((a) => a.approvalStatus === "approved").length,
                disapproved: apps.filter((a) => a.approvalStatus === "disapproved").length,
                simulated: result.simulated !== false,
                note: result.note || null,
              },
            };
          })
          .catch((err) => {
            lastAudit = { startedAt, finishedAt: new Date().toISOString(), ok: false, error: err.message };
            logger.error(`Dashboard SPOCC audit failed: ${err.message}`);
          })
          .finally(() => {
            auditing = false;
          });
        return sendJson(res, 202, { started: true, startedAt });
      }

      // Poll whether an audit is in progress + the last result. `auditing`
      // reflects an audit triggered from ANY source (this UI or a fetch cycle).
      if (req.url === "/api/spocc-status") {
        return sendJson(res, 200, { auditing: auditing || spoccAudit.isAuditing(), lastAudit });
      }

      if (req.url === "/api/status") {
        return sendJson(res, 200, buildModel());
      }

      // Unknown /api/* path: JSON 404 (don't fall through to the SPA).
      if (req.url.split("?")[0].startsWith("/api/")) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: "Not found" }));
      }

      // Serve the built React UI (production / after `npm run build:ui`).
      if (uiIsBuilt()) {
        const urlPath = req.url.split("?")[0];
        // Try the exact static asset first; otherwise fall back to index.html
        // so client-side routing / a bare "/" both load the app.
        if (urlPath !== "/" && serveStaticFile(res, urlPath)) return;
        return serveIndexHtml(res);
      }

      // UI not built (dev: the React app runs on the Vite dev server and proxies
      // /api here). Give a helpful JSON hint at the root.
      if (req.url === "/" || req.url.startsWith("/?")) {
        return sendJson(res, 200, {
          service: "software-fetcher-api",
          message:
            "JSON API for the Software Fetcher. The UI is not built here — run `npm run dev` (React dev server proxies /api to this server), or `npm run build:ui` to bundle the UI so this server can serve it.",
          endpoints: [
            "/api/status",
            "/api/run",
            "/api/run-status",
            "/api/purge",
            "/api/purge-status",
            "/api/spocc/run",
            "/api/spocc-status",
          ],
        });
      }

      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found" }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  server.listen(port, host, () => {
    logger.info(`API server running at http://${host}:${port}  (Ctrl+C to stop)`);
  });

  return server;
}

module.exports = { serve, buildModel };
