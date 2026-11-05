"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const { URL } = require("url");

const logger = require("../logger");

/**
 * Nexus (raw hosted repository) destination.
 *
 * Uploads the staged installer with an HTTP PUT to:
 *   {baseUrl}/repository/{repo}/{prefix}/{app}/{version}/{file}
 *
 * The default layout gives you, e.g.:
 *   https://nexus.example.com/repository/software-installers/software/notepad++/8.9.8/npp.8.9.8.Installer.x64.exe
 *
 * Credentials and base URL come from ENVIRONMENT VARIABLES so no secrets or
 * internal hostnames live in the config file:
 *   NEXUS_URL        e.g. https://nexus.example.com   (or set dest.baseUrl)
 *   NEXUS_USERNAME
 *   NEXUS_PASSWORD   (password or token)
 *
 * dest config:
 *   { "type": "nexus",
 *     "repo": "software-installers",
 *     "prefix": "software",                         // optional, default "software"
 *     "layout": "${prefix}/${app}/${version}/${file}" }  // optional
 */

/**
 * Resolve the connection details (base URL + credentials) for ONE Nexus
 * destination. Each credential/URL field can be sourced from a PER-DESTINATION
 * environment variable named by the dest (`urlEnv`/`usernameEnv`/`passwordEnv`),
 * falling back to the GLOBAL NEXUS_URL/NEXUS_USERNAME/NEXUS_PASSWORD. This lets
 * two nexus destinations point at independent environments while a destination
 * with NO *Env fields behaves EXACTLY as before (global vars, then dest.baseUrl).
 *
 * @param {object} dest  nexus destination config
 * @returns {{ baseUrl: string, auth: string|null, username: string }}
 */
function resolveNexusConnection(dest = {}) {
  // Return the per-dest env var ONLY when the dest named that *Env field AND the
  // value is non-empty; otherwise fall back to the global var's value.
  const pick = (envName, globalName) => {
    if (envName && process.env[envName]) return process.env[envName];
    return process.env[globalName];
  };

  const rawUrl = pick(dest.urlEnv, "NEXUS_URL") || dest.baseUrl || "";
  const baseUrl = rawUrl.trim().replace(/\/+$/, ""); // strip trailing slashes

  const username = pick(dest.usernameEnv, "NEXUS_USERNAME") || "";
  const password = pick(dest.passwordEnv, "NEXUS_PASSWORD") || "";
  const auth = username ? `${username}:${password}` : null;

  return { baseUrl, auth, username };
}

function resolveBaseUrl(dest) {
  return resolveNexusConnection(dest).baseUrl;
}

function buildObjectPath(dest, artifact) {
  const layout = dest.layout || "${prefix}/${app}/${file}";
  // Prefer an explicit Nexus folder name (nexusApp) over the tracking id.
  const appFolder = artifact.nexusApp || artifact.app;
  const vars = {
    prefix: (dest.prefix || "software").replace(/^\/+|\/+$/g, ""),
    app: encodeURIComponent(appFolder),
    version: encodeURIComponent(artifact.version),
    file: encodeURIComponent(artifact.assetName),
  };
  return layout.replace(/\$\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}

function putFile(targetUrl, filePath, auth) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const client = u.protocol === "http:" ? http : https;
    const stat = fs.statSync(filePath);  // nosemgrep: eslint.detect-non-literal-fs-filename

    const headers = {
      "Content-Type": "application/octet-stream",
      "Content-Length": stat.size,
    };
    if (auth) {
      headers.Authorization =
        "Basic " + Buffer.from(auth).toString("base64");
    }

    const req = client.request(
      targetUrl,
      { method: "PUT", headers },
      (res) => {
        const { statusCode } = res;
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          // Nexus returns 201 Created (or 200/204 depending on version/overwrite).
          if (statusCode >= 200 && statusCode < 300) {
            resolve({ statusCode });
          } else {
            reject(
              new Error(
                `Nexus upload failed. HTTP ${statusCode} for ${targetUrl}` +
                  (body ? ` — ${body.slice(0, 300)}` : "")
              )
            );
          }
        });
      }
    );

    req.on("error", reject);
    fs.createReadStream(filePath).pipe(req);  // nosemgrep: eslint.detect-non-literal-fs-filename
  });
}

/**
 * Small authenticated JSON request helper for the Nexus REST API. Follows the
 * same http/https selection as putFile so it works against a local http:// Nexus.
 * Resolves { statusCode, body } where body is parsed JSON (or null on 204/empty).
 */
function apiRequest(targetUrl, { method = "GET", auth } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const client = u.protocol === "http:" ? http : https;
    const headers = { Accept: "application/json" };
    if (auth) {
      headers.Authorization = "Basic " + Buffer.from(auth).toString("base64");
    }

    const req = client.request(targetUrl, { method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(
            new Error(
              `Nexus API ${method} ${targetUrl} failed: HTTP ${res.statusCode}` +
                (body ? ` — ${body.slice(0, 300)}` : "")
            )
          );
        }
        let parsed = null;
        if (body.trim()) {
          try {
            parsed = JSON.parse(body);
          } catch (err) {
            return reject(new Error(`Nexus API returned non-JSON: ${err.message}`));
          }
        }
        resolve({ statusCode: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

/** List every component in a repo, following the continuationToken pagination. */
async function listComponents(baseUrl, repo, auth) {
  const items = [];
  let token = null;
  do {
    let url = `${baseUrl}/service/rest/v1/components?repository=${encodeURIComponent(repo)}`;
    if (token) url += `&continuationToken=${encodeURIComponent(token)}`;
    const { body } = await apiRequest(url, { auth });
    if (body && Array.isArray(body.items)) items.push(...body.items);
    token = body ? body.continuationToken : null;
  } while (token);
  return items;
}

/** Delete a single component by its Nexus id. */
function deleteComponent(baseUrl, id, auth) {
  const url = `${baseUrl}/service/rest/v1/components/${encodeURIComponent(id)}`;
  return apiRequest(url, { method: "DELETE", auth });
}

/**
 * Best-effort timestamp for a component: the newest asset's lastModified /
 * blobCreated / lastDownloaded, as epoch ms. Returns 0 when none is present
 * (which sorts it as oldest — safe, it just makes it a purge candidate).
 */
function componentTimeMs(component) {
  const assets = Array.isArray(component.assets) ? component.assets : [];
  let newest = 0;
  for (const a of assets) {
    const c = a.lastModified || a.blobCreated || a.lastDownloaded;
    const t = c ? Date.parse(c) : NaN;
    if (!Number.isNaN(t) && t > newest) newest = t;
  }
  return newest;
}

/**
 * Split a component's path (under the prefix) into [app, version] segments.
 * For a layout of ${prefix}/${app}/${version}/${file} these are segs[0] and
 * segs[1]. Used for both grouping (by app) and ordering (by version).
 */
function pathSegmentsAfterPrefix(component, prefix) {
  const assets = Array.isArray(component.assets) ? component.assets : [];
  const path = (component.name || (assets[0] && assets[0].path) || "").replace(/^\/+/, "");
  const cleanPrefix = String(prefix || "").replace(/^\/+|\/+$/g, "");
  let rest = path;
  if (cleanPrefix && rest.startsWith(cleanPrefix + "/")) {
    rest = rest.slice(cleanPrefix.length + 1);
  }
  return rest.split("/").filter(Boolean);
}

/**
 * The app folder a component belongs to (the <app> segment). Falls back to the
 * whole remaining path / name / id when the layout has no clear app segment.
 */
function appGroupOf(component, prefix) {
  const segs = pathSegmentsAfterPrefix(component, prefix);
  return segs[0] || component.name || component.id;
}

/** The <version> segment for a component (or null if the layout has none). */
function versionOf(component, prefix) {
  const segs = pathSegmentsAfterPrefix(component, prefix);
  return segs.length >= 2 ? segs[1] : null;
}

// Built-in retention defaults, applied when neither a per-entry override nor
// the destination's own `retention` block supplies a value (AC §2/§3).
const DEFAULT_PURGE_AFTER = "3 months";
const DEFAULT_KEEP_MINIMUM = 1;

/**
 * Build the per-app retention override lookup from the config's software list.
 *
 * The Nexus app folder a component lives under is chosen at upload time as
 * `entry.nexusApp || entry.id` (see `processEntry` in fetcher.js and
 * `buildObjectPath` above), and `appGroupOf()` recovers that same first path
 * segment. So the reverse lookup key for each entry is `entry.nexusApp` falling
 * back to `entry.id` — exactly the mapping the AC requires.
 *
 * @param {Array<object>} softwareList  config.software (or [])
 * @returns {Map<string, object>} appKey -> the entry's `retention` block
 */
function buildRetentionOverrides(softwareList) {
  const map = new Map();
  for (const entry of Array.isArray(softwareList) ? softwareList : []) {
    if (!entry || !entry.id) continue;
    if (!entry.retention || typeof entry.retention !== "object") continue;
    const key = entry.nexusApp || entry.id;
    map.set(key, entry.retention);
  }
  return map;
}

/**
 * Resolve the effective retention rule for one app group, most specific wins:
 *   entry.retention.<field>  →  dest.retention.<field>  →  built-in default
 * (built-in: purgeAfter "3 months", keepMinimum 1). An entry override with
 * `enabled: false` excludes that app from purging entirely.
 *
 * @param {string} appKey    the app folder key (from appGroupOf)
 * @param {object} dest      the nexus destination config
 * @param {Map|null} overrides  app-key -> entry.retention (from buildRetentionOverrides)
 * @returns {{purgeAfter, keepMinimum, enabled, dryRun, source}}
 *   `source` is "override" when the entry supplied the winning purgeAfter,
 *   else "destination" when the destination did, else "default".
 */
function resolveAppRetention(appKey, dest, overrides) {
  const destRetention = (dest && dest.retention) || {};
  const entryRetention =
    overrides && overrides.get ? overrides.get(appKey) || {} : {};

  // enabled:false on the entry override excludes this app entirely.
  const enabled = entryRetention.enabled !== false;

  // purgeAfter: entry → destination → built-in default. Track where it came
  // from so the summary can show DEFAULT vs OVERRIDE per app.
  let purgeAfter;
  let source;
  if (entryRetention.purgeAfter != null && entryRetention.purgeAfter !== "") {
    purgeAfter = entryRetention.purgeAfter;
    source = "override";
  } else if (destRetention.purgeAfter != null && destRetention.purgeAfter !== "") {
    purgeAfter = destRetention.purgeAfter;
    source = "destination";
  } else {
    purgeAfter = DEFAULT_PURGE_AFTER;
    source = "default";
  }

  // keepMinimum: entry → destination → built-in default (1). A per-app override
  // of keepMinimum alone also marks the app as OVERRIDE for observability.
  let keepMinimum;
  if (Number.isInteger(entryRetention.keepMinimum)) {
    keepMinimum = Math.max(0, entryRetention.keepMinimum);
    if (source !== "override") source = "override";
  } else if (Number.isInteger(destRetention.keepMinimum)) {
    keepMinimum = Math.max(0, destRetention.keepMinimum);
  } else {
    keepMinimum = DEFAULT_KEEP_MINIMUM;
  }

  // dryRun: a per-entry dryRun override wins, else the destination's value.
  const dryRun =
    entryRetention.dryRun === true ||
    (entryRetention.dryRun == null && destRetention.dryRun === true);

  return { purgeAfter, keepMinimum, enabled, dryRun, source };
}

/**
 * Apply the retention policy to the Nexus repo: for each app, keep the newest
 * `keepMinimum` versions and delete the rest that are older than `purgeAfter`.
 * The current (newest) version of an app is therefore NEVER purged for age
 * alone — only genuinely superseded, aged-out versions are removed.
 *
 * The effective policy is resolved PER APP (AC §3): a software entry's own
 * `retention` block overrides the destination default for that app only, with
 * the destination default and then a built-in default (3 months / keep 1)
 * filling any gaps. An entry override with `enabled: false` skips that app.
 *
 * @param {object} dest       the nexus destination config (with a `retention` block)
 * @param {Map|null} overrides  app-key -> entry.retention (from buildRetentionOverrides)
 * @returns {Promise<{scanned, deleted, keptRecent, tooNew, dryRun, deletedItems, errors, rules}>}
 */
async function purgeOldVersions(dest, overrides = null) {
  const logger = require("../logger");
  const { parseDuration } = require("../template");
  const { compareSemver } = require("../sources/json-feed");

  const { baseUrl, auth } = resolveNexusConnection(dest);
  if (!baseUrl) throw new Error("Nexus retention: no base URL (set NEXUS_URL or dest.baseUrl).");
  if (!dest.repo) throw new Error('Nexus retention: "repo" is required.');

  // Call via module.exports so tests/probes can stub the network listing.
  const components = await module.exports.listComponents(baseUrl, dest.repo, auth);

  // Group by app, then within each app sort newest-first.
  const groups = new Map();
  for (const c of components) {
    const key = appGroupOf(c, dest.prefix);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }

  // dryRun is reported at the destination level too; a run is "dry" if the
  // destination default is dry (per-app dryRun overrides still apply below).
  const destDryRun = !!(dest.retention && dest.retention.dryRun === true);

  const result = {
    scanned: components.length,
    deleted: 0,
    keptRecent: 0,
    tooNew: 0,
    dryRun: destDryRun,
    deletedItems: [],
    errors: [],
    rules: [], // per-app: { app, source, purgeAfter, keepMinimum, enabled, dryRun }
  };

  for (const [app, list] of groups) {
    // Resolve the effective rule for THIS app (entry override → destination →
    // built-in default). The 3-month default is applied here, not by mutating
    // the destination config.
    const rule = resolveAppRetention(app, dest, overrides);
    const ageMs = parseDuration(rule.purgeAfter);
    if (ageMs == null) {
      const msg = `${app}: could not parse purgeAfter "${rule.purgeAfter}" (try "1 month", "30 days", "6 weeks").`;
      result.errors.push(msg);
      logger.error(`[nexus retention] ${msg}`);
      result.rules.push({
        app,
        source: rule.source,
        purgeAfter: rule.purgeAfter,
        keepMinimum: rule.keepMinimum,
        enabled: rule.enabled,
        dryRun: rule.dryRun,
      });
      continue;
    }
    const cutoff = Date.now() - ageMs;
    const keepMinimum = rule.keepMinimum;
    const dryRun = rule.dryRun;

    result.rules.push({
      app,
      source: rule.source,
      purgeAfter: rule.purgeAfter,
      keepMinimum,
      enabled: rule.enabled,
      dryRun,
    });

    // An entry override with enabled:false excludes this app from purging
    // entirely — never delete any of its versions.
    if (!rule.enabled) {
      logger.info(
        `[nexus retention] ${app}: excluded by per-package rule (retention.enabled=false); ` +
          `${list.length} version(s) kept.`
      );
      result.keptRecent += list.length;
      continue;
    }

    // Order newest-first. Prefer the semantic version in the path (so the true
    // latest is kept even if an older version was re-uploaded more recently);
    // fall back to the upload timestamp when a version can't be parsed.
    list.sort((a, b) => {
      const va = versionOf(a, dest.prefix);
      const vb = versionOf(b, dest.prefix);
      if (va && vb) {
        const cmp = compareSemver(vb, va); // descending -> highest version first
        if (cmp !== 0) return cmp;
      }
      return componentTimeMs(b) - componentTimeMs(a);
    });

    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const label = (c.assets && c.assets[0] && c.assets[0].path) || c.name || c.id;

      // Always keep the newest `keepMinimum` versions, regardless of age.
      if (i < keepMinimum) {
        result.keptRecent += 1;
        continue;
      }
      // Older-but-within-window versions are left alone until they age out.
      if (componentTimeMs(c) > cutoff) {
        result.tooNew += 1;
        continue;
      }

      if (dryRun) {
        result.deleted += 1;
        result.deletedItems.push(label);
        logger.info(`[nexus retention] would delete (dry-run): ${app} — ${label}`);
        continue;
      }
      try {
        await deleteComponent(baseUrl, c.id, auth);
        result.deleted += 1;
        result.deletedItems.push(label);
        logger.info(`[nexus retention] deleted: ${app} — ${label}`);
      } catch (err) {
        result.errors.push(`${label}: ${err.message}`);
        logger.error(`[nexus retention] failed to delete ${label}: ${err.message}`);
      }
    }
  }

  logger.info(
    `[nexus retention] ${destDryRun ? "(dry-run) " : ""}scanned ${result.scanned}, ` +
      `${destDryRun ? "would delete" : "deleted"} ${result.deleted}, ` +
      `kept ${result.keptRecent} recent + ${result.tooNew} within window, ` +
      `${result.errors.length} error(s).`
  );
  // Per-app rule summary so an operator can see whether each app used the
  // DEFAULT (destination/built-in) or a per-package OVERRIDE, and why. An app
  // excluded by a per-package rule (retention.enabled=false) is labelled
  // EXCLUDED rather than DEFAULT — its purgeAfter/keepMinimum are moot because
  // nothing is ever purged for it.
  for (const r of result.rules) {
    const tag = !r.enabled ? "EXCLUDED" : r.source === "override" ? "OVERRIDE" : "DEFAULT";
    const detail = r.enabled
      ? `purgeAfter=${r.purgeAfter}, keepMinimum=${r.keepMinimum}` + (r.dryRun ? " (dry-run)" : "")
      : "retention.enabled=false — never purged";
    logger.info(`[nexus retention] ${r.app}: ${tag} — ${detail}`);
  }

  return result;
}

/**
 * @param {object} dest      destination config
 * @param {object} artifact  { app, version, assetName, stagedPath }
 * @returns {Promise<{ok:boolean, location:string, link:string|null}>}
 */
async function deliver(dest, artifact) {
  const { baseUrl, auth } = resolveNexusConnection(dest);
  if (!baseUrl) {
    throw new Error(
      "Nexus destination: no base URL. Set NEXUS_URL env var or dest.baseUrl."
    );
  }
  if (!dest.repo) {
    throw new Error('Nexus destination: "repo" is required in the config.');
  }

  const objectPath = buildObjectPath(dest, artifact);
  const targetUrl = `${baseUrl}/repository/${dest.repo}/${objectPath}`;

  if (!auth) {
    logger.warn(
      "Nexus destination: NEXUS_USERNAME/NEXUS_PASSWORD not set — attempting anonymous upload (will fail if the repo requires auth)."
    );
  }

  await putFile(targetUrl, artifact.stagedPath, auth);

  return { ok: true, location: targetUrl, link: targetUrl };
}

module.exports = {
  deliver,
  buildObjectPath,
  resolveBaseUrl,
  resolveNexusConnection,
  putFile,
  purgeOldVersions,
  buildRetentionOverrides,
  resolveAppRetention,
  appGroupOf,
  versionOf,
  componentTimeMs,
  listComponents,
  pathSegmentsAfterPrefix,
};
