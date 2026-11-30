"use strict";

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");
const fetcher = require("./fetcher");
const state = require("./state");
const spoccAudit = require("./spocc-audit");
const nexus = require("./destinations/nexus");

// Where multipart uploads are briefly written before being streamed to Nexus.
// Reuses the fetcher's staging convention (packages/fetcher/state/staging).
const UPLOAD_STAGING_DIR = path.resolve(__dirname, "..", "state", "staging");

// Accepted installer extensions for drag-and-drop uploads. Mirrors the UI's
// accept list; the server is the real gate.
const ALLOWED_UPLOAD_EXT = new Set([
  ".exe", ".msi", ".msp", ".dmg", ".pkg", ".tar", ".gz", ".tgz", ".zip",
]);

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
        purgeAfter:
          (nexusDest.retention && nexusDest.retention.purgeAfter) || "3 months",
        keepMinimum:
          nexusDest.retention && Number.isInteger(nexusDest.retention.keepMinimum)
            ? nexusDest.retention.keepMinimum
            : 1,
        // The independent retention schedule (env → config → default) and the
        // last retention pass this process ran (scheduled, CLI, or UI). Lets the
        // dashboard reflect the last scheduled cleanup incl. per-package rules.
        purgeSchedule:
          process.env.PURGE_SCHEDULE || config.purgeSchedule || "0 3 * * *",
        lastRun: fetcher.getLastPurge ? fetcher.getLastPurge() : null,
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
    const isDetect =
      !isManual && (fetcher.resolveMode(entry) === "detect" || entry.source === "scrape");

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
      // Esri patch-set entries carry extra data: a patch count, the newest
      // patch (with its info-page + direct-file links), and a credentials note
      // so the UI can offer an info link AND a direct patch-download link.
      const isPatchSet = !!s.esriPatchSet || entry.source === "esri-patches";
      if (isPatchSet) {
        detect.push({
          id: entry.id,
          name: entry.name,
          source: entry.source,
          detectedVersion: s.detectedVersion || null,
          detectedAt: s.detectedAt || null,
          link:
            entry.infoUrl ||
            (s.latestPatch && s.latestPatch.url) ||
            "https://my.esri.com",
          note: entry.note || null,
          patchCount: s.patchCount != null ? s.patchCount : null,
          latestPatch: s.latestPatch || null,
          patchesByProduct: s.patchesByProduct || [],
          versions: s.patchCount != null ? `${s.patchCount} patch(es)` : null,
          lastCheckedAt: s.lastCheckedAt || null,
        });
      } else {
        // Base-product detect rows (e.g. the four Esri base products + the
        // generic scrape entries). versionSource marks whether the shown
        // version came from the live HTML scrape or the Esri patch-feed
        // fallback; patchFallback carries the patch's links for the UI.
        const patchFallback = s.patchFallback || null;
        detect.push({
          id: entry.id,
          name: entry.name,
          source: entry.source,
          detectedVersion: s.detectedVersion || s.latestVersion || null,
          detectedAt: s.detectedAt || null,
          link: (patchFallback && patchFallback.url) || s.detectedLink || entry.infoUrl || null,
          lastCheckedAt: s.lastCheckedAt || null,
          note: entry.note || null,
          versionSource: s.versionSource || "scrape",
          patchFallback,
        });
      }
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
  // When SPOCC auditing is disabled, never surface stale cached results.
  const spoccEnabled = spoccAudit.isEnabled(config);
  const audit = spoccEnabled ? spoccAudit.loadAudit() : null;
  const spocc = {
    enabled: spoccEnabled,
    available: true,
    lastRunAt: audit ? audit.lastRunAt : null,
    simulated: audit ? audit.simulated !== false : true,
    note: audit ? audit.note || null : null,
    apps: audit ? audit.apps || [] : [],
    appSummaries: audit ? audit.appSummaries || [] : [],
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
    downloads: { enabled: fetcher.isDownloadsEnabled(config) },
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
 * Resolve EVERY enabled Nexus destination from config as an environment list.
 * Each entry carries its own resolved connection (per-destination env vars,
 * falling back to the global NEXUS_* — see nexus.resolveNexusConnection) and an
 * `available` flag: a destination with no resolvable base URL is kept in the
 * list but marked unavailable with a reason, so the UI can report it distinctly.
 *
 * @returns {Array<{dest,label,baseUrl,auth,available,reason}>}
 */
function enabledNexusDests() {
  const config = fetcher.loadConfig();
  return (config.destinations || [])
    .filter((d) => d.type === "nexus" && d.enabled !== false)
    .map((dest) => {
      const { baseUrl, auth } = nexus.resolveNexusConnection(dest);
      const label = dest.label || `nexus:${dest.repo || "?"}`;
      const available = !!baseUrl;
      return {
        dest,
        label,
        baseUrl,
        auth,
        available,
        reason: available
          ? null
          : "NEXUS URL not configured (set its urlEnv/NEXUS_URL)",
      };
    });
}

/**
 * Guard for the upload endpoints: returns an { error, code } object when NO
 * nexus environment is usable (none enabled, or every one is unavailable),
 * otherwise null. The 503 message matches the historical single-env wording.
 */
function nexusUploadGuard(envs) {
  if (!envs.length || !envs.some((e) => e.available)) {
    return {
      error:
        "Nexus is not configured. Enable a nexus destination in config/software.json and set NEXUS_URL, NEXUS_USERNAME, NEXUS_PASSWORD.",
      code: 503,
    };
  }
  return null;
}

/**
 * Resolve the real Nexus app folder for a user-supplied `app` value. The UI
 * sends either an entry id or its nexusApp; this validates it against config
 * and returns the sanitized folder name actually used in the Nexus path.
 * Returns null if the value matches no configured entry.
 */
function resolveConfiguredEntry(appValue) {
  if (typeof appValue !== "string" || !appValue) return null;
  const software = fetcher.loadConfig().software || [];
  // Prefer an exact id match: several entries can share one nexusApp folder
  // (e.g. the Esri entries), and the UI sends the unique entry id.
  const byId = software.find((entry) => entry.id === appValue);
  if (byId) return byId;
  return software.find((entry) => (entry.nexusApp || entry.id) === appValue) || null;
}

function resolveConfiguredApp(appValue) {
  const entry = resolveConfiguredEntry(appValue);
  return entry ? entry.nexusApp || entry.id : null;
}

/**
 * Sanitize a single path segment (app folder or filename): reject traversal and
 * anything outside [a-zA-Z0-9._+-]. Returns the value unchanged when safe, or
 * null when it must be rejected.
 */
function safeSegment(value) {
  if (typeof value !== "string" || !value) return null;
  if (value.includes("..") || value.includes("/") || value.includes("\\")) {
    return null;
  }
  if (!/^[a-zA-Z0-9._+-]+$/.test(value)) return null;
  return value;
}

const VERSION_MAX_LEN = 64;

function isVersionChar(ch, first) {
  const code = ch.charCodeAt(0);
  const alnum =
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  if (alnum) return true;
  return !first && (ch === "." || ch === "_" || ch === "+" || ch === "-");
}

/**
 * Validate the user-supplied version folder and optional subfolder for a
 * hand upload. Version is a strict allowlist (letters/digits then . _ + -,
 * max 64, no ".."), checked with a linear character loop. The subfolder must
 * be an exact member of the app's configured uploadSubfolders (required when
 * the app defines any, rejected when it defines none).
 * Returns { ok: true, version, subfolder } or { ok: false, error }.
 */
function validateUploadSegments(appEntry, version, subfolder) {
  if (typeof version !== "string" || !version) {
    return { ok: false, error: "Version is required." };
  }
  let valid = version.length <= VERSION_MAX_LEN && !version.includes("..");
  for (let i = 0; valid && i < version.length; i++) {
    valid = isVersionChar(version[i], i === 0);
  }
  if (!valid) {
    return {
      ok: false,
      error: "Invalid version: use letters, digits, '.', '_', '+', '-' (max 64).",
    };
  }
  const allowed =
    appEntry && Array.isArray(appEntry.uploadSubfolders) ? appEntry.uploadSubfolders : [];
  const hasSub = subfolder !== undefined && subfolder !== null && subfolder !== "";
  if (allowed.length) {
    if (!hasSub) {
      return {
        ok: false,
        error: `Subfolder is required for this app. Choose one of: ${allowed.join(", ")}.`,
      };
    }
    if (typeof subfolder !== "string" || !allowed.includes(subfolder)) {
      return { ok: false, error: "Unknown subfolder." };
    }
    return { ok: true, version, subfolder };
  }
  if (hasSub) return { ok: false, error: "This app does not use subfolders." };
  return { ok: true, version, subfolder: null };
}

/**
 * Build the Nexus content URL for an uploaded file. Uses the dest's prefix
 * (default "software") under its repo, as
 * {baseUrl}/repository/{repo}/{prefix}/{app}/{version}/[{subfolder}/]{file}.
 */
function uploadTargetUrl(baseUrl, dest, appFolder, version, subfolder, filename) {
  const repo = dest.repo || "software-installers";
  const prefix = (dest.prefix || "software").replace(/^\/+|\/+$/g, "");
  const segs = [prefix, appFolder, version, subfolder, filename]
    .filter(Boolean)
    .map((s) => encodeURIComponent(s));
  return `${baseUrl}/repository/${encodeURIComponent(repo)}/${segs.join("/")}`;
}

/**
 * HEAD a Nexus URL to see whether the file already exists. Resolves
 * { exists, statusCode }. 200/204 => exists; 404 => not; other => throws.
 */
function nexusHead(targetUrl, auth) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const client = u.protocol === "http:" ? http : https;
    const headers = {};
    if (auth) {
      headers.Authorization = "Basic " + Buffer.from(auth).toString("base64");
    }
    const req = client.request(targetUrl, { method: "HEAD", headers }, (res) => {
      const code = res.statusCode;
      res.resume(); // drain
      if (code === 200 || code === 204) return resolve({ exists: true, statusCode: code });
      if (code === 404) return resolve({ exists: false, statusCode: code });
      reject(new Error(`Nexus HEAD ${targetUrl} returned HTTP ${code}`));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Minimal streaming multipart/form-data parser for a single file upload plus
 * simple text fields. Writes the file part to disk as it arrives (never buffers
 * the whole body in memory) so 100+ MB installers stream through.
 *
 * Resolves { fields, filePath, filename } where fields holds the non-file text
 * parts (e.g. { app }). Rejects on malformed input. The caller owns cleanup of
 * filePath / its staging dir.
 */
const MAX_FIELD_BYTES = 4096;

function parseMultipartToFile(req, boundary) {
  return new Promise((resolve, reject) => {
    const unique = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    const stageDir = path.join(UPLOAD_STAGING_DIR, "upload-" + unique);
    fs.mkdirSync(stageDir, { recursive: true });  // nosemgrep: eslint.detect-non-literal-fs-filename

    const boundaryBuf = Buffer.from("--" + boundary);
    const CRLF = Buffer.from("\r\n");

    const fields = {};
    let filename = null;
    let filePath = null;
    let writeStream = null;

    let buffer = Buffer.alloc(0);
    // Parser state: "preamble" (before first boundary), "headers" (reading a
    // part's headers), "file" (streaming a file part body to disk), "field"
    // (buffering a small text field body), "done".
    let mode = "preamble";
    let currentField = null; // { name, chunks } when buffering a text field
    let finished = false;

    function fail(err) {
      if (finished) return;
      finished = true;
      try { if (writeStream) writeStream.destroy(); } catch (_) {}
      cleanupStageDir(stageDir);
      reject(err);
    }

    function indexOfBuf(hay, needle, from) {
      return hay.indexOf(needle, from);
    }

    // Process whatever is in `buffer` as far as possible without blocking the
    // stream. For the file part we flush all-but-the-last-(boundary length)
    // bytes to disk so a boundary split across chunks is still detected.
    function pump(isEnd) {
      /* eslint-disable no-constant-condition */
      while (true) {
        if (mode === "preamble") {
          const idx = indexOfBuf(buffer, boundaryBuf, 0);
          if (idx === -1) {
            // Keep a tail that might contain a partial boundary.
            if (buffer.length > boundaryBuf.length) {
              buffer = buffer.slice(buffer.length - boundaryBuf.length);
            }
            return;
          }
          buffer = buffer.slice(idx + boundaryBuf.length);
          mode = "afterBoundary";
          continue;
        }

        if (mode === "afterBoundary") {
          // Either "--" (final boundary) or CRLF then part headers.
          if (buffer.length < 2) return;
          if (buffer[0] === 0x2d && buffer[1] === 0x2d) {
            mode = "done";
            return;
          }
          // Expect CRLF.
          const nl = indexOfBuf(buffer, CRLF, 0);
          if (nl !== 0) {
            if (buffer.length < 2) return;
          }
          buffer = buffer.slice(2); // drop the CRLF after the boundary
          mode = "headers";
          continue;
        }

        if (mode === "headers") {
          const sep = indexOfBuf(buffer, Buffer.from("\r\n\r\n"), 0);
          if (sep === -1) return; // need more data
          const headerBlock = buffer.slice(0, sep).toString("utf8");
          buffer = buffer.slice(sep + 4);

          const disp = headerBlock
            .split("\r\n")
            .find((l) => /^content-disposition:/i.test(l)) || "";
          const nameMatch = disp.match(/name="([^"]*)"/i);
          const fileMatch = disp.match(/filename="([^"]*)"/i);
          const partName = nameMatch ? nameMatch[1] : null;

          if (fileMatch) {
            filename = path.basename(fileMatch[1].replace(/\\/g, "/"));
            filePath = path.join(stageDir, filename || "upload.bin");
            writeStream = fs.createWriteStream(filePath);  // nosemgrep: eslint.detect-non-literal-fs-filename
            writeStream.on("error", fail);
            mode = "file";
          } else {
            currentField = { name: partName, chunks: [], size: 0 };
            mode = "field";
          }
          continue;
        }

        if (mode === "file" || mode === "field") {
          const idx = indexOfBuf(buffer, boundaryBuf, 0);
          if (idx === -1) {
            // No boundary yet. Flush everything except a possible partial
            // boundary + its leading CRLF at the tail.
            const keep = boundaryBuf.length + 2;
            if (buffer.length > keep) {
              const flush = buffer.slice(0, buffer.length - keep);
              if (mode === "file") writeStream.write(flush);
              else {
                currentField.size += flush.length;
                if (currentField.size > MAX_FIELD_BYTES) return fail(new Error("Form field too large."));
                currentField.chunks.push(flush);
              }
              buffer = buffer.slice(buffer.length - keep);
            }
            return;
          }
          // The boundary is preceded by a CRLF that belongs to the delimiter,
          // not the content — drop it.
          let end = idx;
          if (end >= 2 && buffer[end - 2] === 0x0d && buffer[end - 1] === 0x0a) {
            end -= 2;
          }
          const content = buffer.slice(0, end);
          if (mode === "file") {
            writeStream.write(content);
          } else {
            currentField.size += content.length;
            if (currentField.size > MAX_FIELD_BYTES) return fail(new Error("Form field too large."));
            currentField.chunks.push(content);
            fields[currentField.name] = Buffer.concat(currentField.chunks).toString("utf8");
            currentField = null;
          }
          buffer = buffer.slice(idx + boundaryBuf.length);
          if (mode === "file") {
            // Close the file stream before moving on.
            writeStream.end();
            writeStream = null;
          }
          mode = "afterBoundary";
          continue;
        }

        if (mode === "done") return;
        return;
      }
    }

    req.on("data", (chunk) => {
      if (finished) return;
      buffer = Buffer.concat([buffer, chunk]);
      try {
        pump(false);
      } catch (err) {
        fail(err);
      }
    });

    req.on("end", () => {
      if (finished) return;
      try {
        pump(true);
      } catch (err) {
        return fail(err);
      }
      const done = () => {
        if (finished) return;
        finished = true;
        resolve({ fields, filePath, filename, stageDir });
      };
      if (writeStream) {
        writeStream.end(done);
        writeStream = null;
      } else {
        done();
      }
    });

    req.on("error", fail);
  });
}

/**
 * Remove an upload staging directory, best-effort. On Windows the OS can hold
 * the file handle for a brief moment after the Nexus read stream ends, so a
 * first synchronous rmSync may fail with EBUSY/EPERM; retry a couple of times
 * on a short delay before giving up quietly.
 */
function cleanupStageDir(dir, attempt = 0) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });  // nosemgrep: eslint.detect-non-literal-fs-filename
  } catch (_) {
    if (attempt < 3) {
      setTimeout(() => cleanupStageDir(dir, attempt + 1), 150);
    }
  }
}

/** Read a request body fully as a UTF-8 string (for small JSON bodies). */
function readJsonBody(req, maxBytes = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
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
        if (!spoccAudit.isEnabled(fetcher.loadConfig())) {
          return sendJson(res, 409, { error: "SPOCC auditing is disabled" });
        }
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

      // List every configured software entry for the upload dropdown.
      if (req.url === "/api/apps" && req.method === "GET") {
        const config = fetcher.loadConfig();
        const apps = (config.software || []).map((e) => ({
          id: e.id,
          name: e.name,
          nexusApp: e.nexusApp || e.id,
          uploadSubfolders: Array.isArray(e.uploadSubfolders) ? e.uploadSubfolders : [],
        }));
        return sendJson(res, 200, { apps });
      }

      // Check whether a file already exists in Nexus (HEAD). Body: { app, filename, version, subfolder }.
      // Fans out across every enabled nexus environment and reports each one.
      if (req.url.split("?")[0] === "/api/nexus-check" && req.method === "POST") {
        const envs = enabledNexusDests();
        const guard = nexusUploadGuard(envs);
        if (guard) return sendJson(res, guard.code, { error: guard.error });
        readJsonBody(req)
          .then(async (body) => {
            const entry = resolveConfiguredEntry(body.app);
            const appFolder = entry ? entry.nexusApp || entry.id : null;
            if (!appFolder) {
              return sendJson(res, 400, { error: "Unknown app. Pick a configured software entry." });
            }
            const safeApp = safeSegment(appFolder);
            const safeName = safeSegment(path.basename(String(body.filename || "")));
            if (!safeApp || !safeName) {
              return sendJson(res, 400, { error: "Invalid app or filename." });
            }
            const seg = validateUploadSegments(entry, body.version, body.subfolder);
            if (!seg.ok) return sendJson(res, 400, { error: seg.error });
            const environments = [];
            for (const env of envs) {
              if (!env.available) {
                environments.push({
                  label: env.label,
                  url: null,
                  exists: false,
                  available: false,
                  reason: env.reason,
                });
                continue;
              }
              const url = uploadTargetUrl(env.baseUrl, env.dest, safeApp, seg.version, seg.subfolder, safeName);
              try {
                const { exists } = await nexusHead(url, env.auth);
                environments.push({ label: env.label, url, exists, available: true, reason: null });
              } catch (err) {
                environments.push({
                  label: env.label,
                  url,
                  exists: false,
                  available: true,
                  reason: `check failed: ${err.message}`,
                });
              }
            }
            return sendJson(res, 200, { environments });
          })
          .catch((err) => sendJson(res, 400, { error: err.message }));
        return;
      }

      // Multipart file upload, streamed through a temp file, then fanned out to
      // every enabled Nexus environment (the staged temp file is PUT to each).
      if (req.url.split("?")[0] === "/api/dropzone-upload" && req.method === "POST") {
        const envs = enabledNexusDests();
        const guard = nexusUploadGuard(envs);
        if (guard) return sendJson(res, guard.code, { error: guard.error });

        const contentType = req.headers["content-type"] || "";
        const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
        if (!/multipart\/form-data/i.test(contentType) || !m) {
          return sendJson(res, 400, { error: "Expected multipart/form-data with a boundary." });
        }
        const boundary = (m[1] || m[2]).trim();

        let stageDirToClean = null;
        parseMultipartToFile(req, boundary)
          .then(async ({ fields, filePath, filename, stageDir }) => {
            stageDirToClean = stageDir;
            if (!filePath || !filename) {
              return sendJson(res, 400, { error: "No file part found in the upload." });
            }

            const entry = resolveConfiguredEntry(fields.app);
            const appFolder = entry ? entry.nexusApp || entry.id : null;
            if (!appFolder) {
              return sendJson(res, 400, { error: "Unknown app. Pick a configured software entry." });
            }
            const safeApp = safeSegment(appFolder);
            const safeName = safeSegment(path.basename(filename));
            if (!safeApp || !safeName) {
              return sendJson(res, 400, { error: "Invalid app or filename (illegal characters)." });
            }
            const ext = path.extname(safeName).toLowerCase();
            if (!ALLOWED_UPLOAD_EXT.has(ext)) {
              return sendJson(res, 400, { error: `File type ${ext || "(none)"} is not allowed.` });
            }

            const seg = validateUploadSegments(entry, fields.version, fields.subfolder);
            if (!seg.ok) return sendJson(res, 400, { error: seg.error });

            const overwriteParam = new URLSearchParams(req.url.split("?")[1] || "").get("overwrite");
            const overwrite = overwriteParam === "1" || overwriteParam === "true";

            // Upload to EVERY available environment independently: one failing
            // env must not abort the others, so each is wrapped in try/catch.
            // The same staged temp file is re-streamed per env (putFile opens
            // its own read stream), so there is no re-buffering.
            const environments = [];
            for (const env of envs) {
              if (!env.available) {
                environments.push({ label: env.label, url: null, status: "failed", error: env.reason });
                continue;
              }
              const url = uploadTargetUrl(env.baseUrl, env.dest, safeApp, seg.version, seg.subfolder, safeName);
              try {
                if (!overwrite) {
                  try {
                    const { exists } = await nexusHead(url, env.auth);
                    if (exists) {
                      environments.push({ label: env.label, url, status: "exists" });
                      continue;
                    }
                  } catch (_) {
                    // HEAD failed (e.g. method not allowed) — fall through and PUT.
                  }
                }
                await nexus.putFile(url, filePath, env.auth);
                logger.info(`Dashboard: uploaded ${safeName} to [${env.label}] (${safeApp}/${seg.version}${seg.subfolder ? "/" + seg.subfolder : ""}).`);
                environments.push({ label: env.label, url, status: "uploaded" });
              } catch (err) {
                logger.error(`Dashboard upload to [${env.label}] failed: ${err.message}`);
                environments.push({ label: env.label, url, status: "failed", error: err.message });
              }
            }

            // ok when at least one environment accepted the file (uploaded or
            // already present) and none-fatal: a per-env failure still lets the
            // others count. Only an all-failed result reports ok:false.
            const ok = environments.some((e) => e.status === "uploaded" || e.status === "exists");
            return sendJson(res, 200, { ok, filename: safeName, environments });
          })
          .catch((err) => {
            logger.error(`Dashboard upload failed: ${err.message}`);
            if (!res.headersSent) sendJson(res, 500, { error: err.message });
          })
          .finally(() => {
            if (stageDirToClean) cleanupStageDir(stageDirToClean);
          });
        return;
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
            "/api/apps",
            "/api/nexus-check",
            "/api/dropzone-upload",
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

module.exports = {
  serve,
  buildModel,
  safeSegment,
  validateUploadSegments,
  uploadTargetUrl,
  resolveConfiguredEntry,
  resolveConfiguredApp,
};
