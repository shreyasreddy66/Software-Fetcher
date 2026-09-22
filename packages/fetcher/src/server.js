"use strict";

const http = require("http");
const fetcher = require("./fetcher");
const state = require("./state");

/**
 * Build the dashboard data model from config + tracked state.
 * Classifies each software entry into one of three groups:
 *   - downloaded : auto-fetched (github/direct/json-feed/sourceforge)
 *   - detect     : detect-only sources (scrape) — reported, not downloaded
 *   - manual     : source "manual" — can't auto-download (may still detect)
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
      const deliveries = s.deliveries || [];
      // Prefer the Nexus delivery for display (clickable to the Nexus UI);
      // fall back to a folder delivery, then the legacy filePath.
      const nexusDelivery = deliveries.find((d) => d.type === "nexus");
      const folderDelivery = deliveries.find((d) => d.type === "folder");
      const chosen = nexusDelivery || folderDelivery || deliveries[0] || null;

      let location = (chosen && chosen.location) || s.filePath || null;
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

  return {
    generatedAt: new Date().toISOString(),
    destinations: require("./destinations").describe(config),
    counts: {
      downloaded: downloaded.length,
      detect: detect.length,
      manual: manual.length,
    },
    nexusRetention,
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

// ---- HTML rendering (server-side, no client framework) ------------------

function esc(v) {
  if (v === null || v === undefined) return "";
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Human "2 days ago" style relative time. The exact local timestamp is kept in
 * the title attribute so hovering still shows precision.
 */
function relativeTime(iso) {
  const d = new Date(iso);
  const diffMs = Date.now() - d.getTime();
  const past = diffMs >= 0;
  const s = Math.abs(diffMs) / 1000;
  const units = [
    ["year", 31536000],
    ["month", 2592000],
    ["week", 604800],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
  ];
  if (s < 45) return "just now";
  for (const [name, secs] of units) {
    const n = Math.floor(s / secs);
    if (n >= 1) {
      const label = `${n} ${name}${n === 1 ? "" : "s"}`;
      return past ? `${label} ago` : `in ${label}`;
    }
  }
  return "just now";
}

function fmtDate(iso) {
  if (!iso) return '<span class="muted">never</span>';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return esc(iso);
  // Relative label, with the exact local time on hover.
  return `<span title="${esc(d.toLocaleString())}">${esc(relativeTime(iso))}</span>`;
}

function linkCell(url) {
  if (!url) return '<span class="muted">—</span>';
  return `<a href="${esc(url)}" target="_blank" rel="noopener">Download</a>`;
}

/**
 * Location cell for downloaded items: if it's a Nexus delivery, render a link
 * to the Nexus browse folder; otherwise show the (folder) path as text.
 */
function locationCell(it) {
  if (!it.location) return '<span class="muted">—</span>';
  if (it.locationType === "nexus" && it.locationLink) {
    return `<a href="${esc(it.locationLink)}" target="_blank" rel="noopener" title="${esc(it.location)}">Nexus: ${esc(it.location)}</a>`;
  }
  return `<span class="path" title="${esc(it.location)}">${esc(it.location)}</span>`;
}

function renderPage(model) {
  const downloadedRows = model.downloaded
    .map(
      (it) => `<tr>
      <td>${esc(it.name)}</td>
      <td>${esc(it.fetchedVersion) || '<span class="muted">never</span>'}
        ${it.updateAvailable ? `<span class="badge warn">update: ${esc(it.latestVersion)}</span>` : ""}</td>
      <td>${fmtDate(it.fetchedAt)}</td>
      <td>${fmtDate(it.lastCheckedAt)}</td>
      <td>${locationCell(it)}</td>
    </tr>`
    )
    .join("");

  const detectRows = model.detect
    .map(
      (it) => `<tr>
      <td>${esc(it.name)}</td>
      <td>${esc(it.detectedVersion) || '<span class="muted">unknown</span>'}</td>
      <td>${fmtDate(it.detectedAt)}</td>
      <td>${fmtDate(it.lastCheckedAt)}</td>
      <td>${linkCell(it.link)}</td>
    </tr>`
    )
    .join("");

  const manualRows = model.manual
    .map(
      (it) => `<tr>
      <td>${esc(it.name)}
        ${it.detectable ? '<span class="badge ok">detected</span>' : '<span class="badge">no version feed</span>'}</td>
      <td>${esc(it.detectedVersion) || '<span class="muted">unknown</span>'}</td>
      <td>${fmtDate(it.detectedAt)}</td>
      <td>${linkCell(it.link)}</td>
      <td class="note">${esc(it.note)}</td>
    </tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Software Fetcher — Dashboard</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif;
    margin: 0; padding: 24px; line-height: 1.4; background: #f6f7f9; color: #1a1a1a; }
  @media (prefers-color-scheme: dark) {
    body { background: #16181d; color: #e6e6e6; }
    section, header { background: #1f2229 !important; }
    th { background: #262a33 !important; }
    tr:nth-child(even) td { background: #23262e !important; }
    a { color: #6ea8fe; }
    .path, .note { color: #a9b1bd; }
  }
  header { background: #fff; border-radius: 10px; padding: 16px 20px; margin-bottom: 20px;
    box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  h1 { margin: 0 0 4px; font-size: 20px; }
  .sub { color: #666; font-size: 13px; }
  .summary { display: flex; gap: 12px; margin-top: 12px; flex-wrap: wrap; }
  .stat { background: #eef1f5; border-radius: 8px; padding: 8px 14px; font-size: 13px; }
  .stat b { font-size: 18px; display: block; }
  section { background: #fff; border-radius: 10px; padding: 8px 20px 20px; margin-bottom: 20px;
    box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  h2 { font-size: 16px; }
  h2 .count { color: #888; font-weight: normal; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
  th { background: #f2f4f7; position: sticky; top: 0; }
  tr:nth-child(even) td { background: #fafbfc; }
  .muted { color: #9aa0a6; }
  .path { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: #555; word-break: break-all; }
  .note { color: #666; max-width: 380px; }
  .badge { display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 10px;
    background: #e5e7eb; color: #444; margin-left: 6px; }
  .badge.ok { background: #d7f5dd; color: #10692a; }
  .badge.warn { background: #ffe8cc; color: #a5480a; }
  footer { color: #888; font-size: 12px; text-align: center; margin-top: 8px; }
  .actions { margin-top: 14px; display: flex; align-items: center; gap: 12px; }
  button { font-size: 14px; padding: 8px 16px; border: 0; border-radius: 8px; cursor: pointer;
    background: #1a6ae0; color: #fff; }
  button:hover { background: #155ac0; }
  button:disabled { background: #9aa7bd; cursor: default; }
  .runmsg { font-size: 13px; color: #555; }
  .runmsg.err { color: #b00; }
  .runmsg.ok { color: #10692a; }
  .legend { margin-top: 14px; font-size: 13px; border-top: 1px solid #e5e7eb; padding-top: 10px; }
  .legend summary { cursor: pointer; color: #1a6ae0; font-weight: 500; }
  .legend dl { margin: 10px 0 0; display: grid; grid-template-columns: max-content 1fr;
    gap: 4px 16px; }
  .legend dt { font-weight: 600; }
  .legend dd { margin: 0; color: #555; }
  .legend-note { color: #444; margin: 10px 0 0; }
  @media (prefers-color-scheme: dark) {
    .legend dd, .legend-note { color: #a9b1bd; }
  }
</style>
</head>
<body>
<header>
  <h1>Software Fetcher — Dashboard</h1>
  <div class="sub">Destinations: ${esc(model.destinations) || "folder"} &middot;
    generated ${fmtDate(model.generatedAt)}</div>
  <div class="summary">
    <div class="stat"><b>${model.counts.downloaded}</b> auto-downloaded</div>
    <div class="stat"><b>${model.counts.detect}</b> detect-only</div>
    <div class="stat"><b>${model.counts.manual}</b> manual / can't auto-download</div>
  </div>
  <div class="actions">
    <button id="runBtn" type="button">Run check now</button>
    <span id="runMsg" class="runmsg"></span>
  </div>
  <details class="legend">
    <summary>What do these columns mean?</summary>
    <dl>
      <dt>Last checked</dt>
      <dd>When the tool last looked at the source — <b>every run</b>, whether or
        not anything changed.</dd>
      <dt>Downloaded version</dt>
      <dd>The version of the installer currently saved to the destination(s).</dd>
      <dt>Last downloaded</dt>
      <dd>When that installer was last actually fetched and saved. Only changes
        when a <b>new version is downloaded</b> — not on every run.</dd>
      <dt>Latest detected</dt>
      <dd>For detect-only / manual software (not downloaded): the newest version
        seen on the vendor's site.</dd>
      <dt>Last detected</dt>
      <dd>When that detected version last <b>changed</b> to something new — not
        every run.</dd>
    </dl>
    <p class="legend-note">In short: <b>Last checked</b> = we looked;
      <b>Last downloaded</b> / <b>Last detected</b> = something actually changed.</p>
  </details>
</header>

<section>
  <h2>Auto-downloaded software <span class="count">(${model.counts.downloaded})</span></h2>
  <table>
    <thead><tr><th>Software</th><th>Downloaded version</th><th>Last downloaded</th>
      <th>Last checked</th><th>Location</th></tr></thead>
    <tbody>${downloadedRows || '<tr><td colspan="5" class="muted">none</td></tr>'}</tbody>
  </table>
</section>

<section>
  <h2>Detect-only software <span class="count">(${model.counts.detect})</span></h2>
  <div class="sub">Not downloaded automatically — a new version is reported so you can grab it.</div>
  <table>
    <thead><tr><th>Software</th><th>Latest detected</th><th>Last detected</th>
      <th>Last checked</th><th>Download</th></tr></thead>
    <tbody>${detectRows || '<tr><td colspan="5" class="muted">none</td></tr>'}</tbody>
  </table>
</section>

<section>
  <h2>Manual — can't auto-download <span class="count">(${model.counts.manual})</span></h2>
  <div class="sub">Licensed or blocked installers. Where a version feed exists it's detected; otherwise "unknown".</div>
  <table>
    <thead><tr><th>Software</th><th>Latest detected</th><th>Last detected</th>
      <th>Where to get it</th><th>Why manual</th></tr></thead>
    <tbody>${manualRows || '<tr><td colspan="5" class="muted">none</td></tr>'}</tbody>
  </table>
</section>

<footer>Reads config/software.json + state/versions.json. Use "Run check now" to fetch on demand.</footer>
<script>
(function () {
  var btn = document.getElementById("runBtn");
  var msg = document.getElementById("runMsg");
  if (!btn) return;

  function setMsg(text, cls) {
    msg.textContent = text;
    msg.className = "runmsg" + (cls ? " " + cls : "");
  }

  // If a run is already going (e.g. page opened mid-run), reflect that.
  function checkOngoing() {
    fetch("/api/run-status").then(function (r) { return r.json(); }).then(function (s) {
      if (s.running) { btn.disabled = true; setMsg("Check in progress…"); poll(); }
      else if (s.lastRun && s.lastRun.ok && s.lastRun.summary) {
        var x = s.lastRun.summary;
        setMsg("Last run: " + x.downloaded + " downloaded, " + x.available + " available, " + x.errors + " error(s).", "ok");
      }
    }).catch(function () {});
  }

  function poll() {
    fetch("/api/run-status").then(function (r) { return r.json(); }).then(function (s) {
      if (s.running) { setTimeout(poll, 1500); return; }
      btn.disabled = false;
      if (s.lastRun && s.lastRun.ok) {
        var x = s.lastRun.summary;
        setMsg("Done: " + x.downloaded + " downloaded, " + x.available + " available, " +
          x.upToDate + " up-to-date, " + x.errors + " error(s). Reloading…", "ok");
        setTimeout(function () { location.reload(); }, 1200);
      } else if (s.lastRun) {
        setMsg("Run failed: " + (s.lastRun.error || "unknown error"), "err");
      }
    }).catch(function () { btn.disabled = false; setMsg("Lost connection while polling.", "err"); });
  }

  btn.addEventListener("click", function () {
    btn.disabled = true;
    setMsg("Starting check…");
    fetch("/api/run", { method: "POST" }).then(function (r) {
      if (r.status === 409) { setMsg("A check is already in progress.", "err"); return; }
      setMsg("Check in progress… (this can take a minute)");
      poll();
    }).catch(function () { btn.disabled = false; setMsg("Could not start check.", "err"); });
  });

  checkOngoing();
})();
</script>
</body>
</html>`;
}

/**
 * Start the dashboard HTTP server.
 * Routes:
 *   GET /            -> HTML dashboard
 *   GET /api/status  -> JSON model
 */
function serve(port = 8787, host = "127.0.0.1") {
  const logger = require("./logger");

  // Guard so the "Run check" button can't launch overlapping cycles.
  let running = false;
  let lastRun = null; // { startedAt, finishedAt, ok, summary, error }

  // Same guard for the Nexus retention purge.
  let purging = false;
  let lastPurge = null; // { startedAt, finishedAt, ok, dryRun, summary, error }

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
      // Trigger a fetch cycle (one at a time).
      if (req.url === "/api/run" && req.method === "POST") {
        if (running) {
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

      // Poll whether a run is in progress + the last result.
      if (req.url === "/api/run-status") {
        return sendJson(res, 200, { running, lastRun });
      }

      // Trigger a Nexus retention purge (one at a time). Add ?dryRun=1 to preview.
      if (req.url.split("?")[0] === "/api/purge" && req.method === "POST") {
        if (purging) {
          return sendJson(res, 409, { purging: true, message: "A purge is already in progress." });
        }
        const dryRun = /[?&]dryRun=(1|true)\b/.test(req.url);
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

      if (req.url === "/api/status") {
        return sendJson(res, 200, buildModel());
      }
      if (req.url === "/" || req.url.startsWith("/?")) {
        const html = renderPage(buildModel());
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Error building dashboard: " + err.message);
    }
  });

  server.listen(port, host, () => {
    logger.info(`Dashboard running at http://${host}:${port}  (Ctrl+C to stop)`);
  });

  return server;
}

module.exports = { serve, buildModel, renderPage };
