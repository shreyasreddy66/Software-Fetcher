"use strict";

const path = require("path");
const http = require("../http");
const logger = require("../logger");

// Resolvers reused to resolve a real version via `versionSource` (see below).
// Required lazily-at-top (not inside the function) because these are stable
// peer modules; `fetcher.js` already requires them the same way.
const RESOLVERS = {
  scrape: require("./scrape"),
  github: require("./github"),
  "json-feed": require("./json-feed"),
};

/**
 * "direct" source: a stable, usually UNVERSIONED download URL (e.g. AWS CLI,
 * VC++ redistributables, VS Code, Edge WebView2, SSM Agent, CloudWatch Agent).
 *
 * Because these URLs always point at "latest", there is often no version
 * number to read. Change detection therefore falls back to a fingerprint built
 * from the server's ETag / Last-Modified / Content-Length headers.
 *
 * Config fields:
 *   url            (required) the stable download URL
 *   assetName      (optional) filename to save as; defaults to URL basename
 *   version        (optional) a static/explicit version label for display
 *   versionSource  (optional) resolve the REAL product version from a separate
 *                  feed, reusing an existing resolver type. Shape:
 *                    { source: "scrape"|"github"|"json-feed", ...resolverFields }
 *                  where the resolver fields are that resolver's own options
 *                  (scrape: versionUrl + versionRegex; github: repo +
 *                  selectLatest; json-feed: versionUrl + versionField/findLatest).
 *                  When present and it resolves a non-empty version, that
 *                  version LABELS the entry (display/filename/state/Nexus) and
 *                  `realVersion: true` is set. The download URL is unchanged
 *                  (always the direct `url`) and change detection stays
 *                  fingerprint-driven. On any failure (unreachable feed, no
 *                  match, parse error), a warning is logged and the entry falls
 *                  back to the Last-Modified date version — the entry never
 *                  fails because of versionSource.
 *
 * Returns a resolution with versionStrategy "content-hash" so the orchestrator
 * knows to compare the fingerprint (and, after download, the file hash).
 */
async function resolveLatest(entry) {
  if (!entry.url) {
    throw new Error(`direct source for "${entry.id}" requires a "url" field.`);
  }

  const info = await http.headInfo(entry.url);
  const h = info.headers || {};

  // Build a fingerprint from whatever change-indicating headers are available.
  const fingerprintParts = [
    h.etag || "",
    h["last-modified"] || "",
    h["content-length"] || "",
  ].filter(Boolean);
  const fingerprint = fingerprintParts.join("|") || null;

  // Derive the asset filename from config or the final (post-redirect) URL.
  let assetName = entry.assetName;
  if (!assetName) {
    const urlForName = info.finalUrl || entry.url;
    assetName = path.basename(new URL(urlForName).pathname) || `${entry.id}-download`;
  }

  // Display version: explicit config value, or a short form of the fingerprint.
  const dateVersion =
    entry.version ||
    (h["last-modified"] ? new Date(h["last-modified"]).toISOString().slice(0, 10) : null) ||
    "latest";

  const result = {
    version: dateVersion,
    assetName,
    downloadUrl: entry.url,
    versionStrategy: "content-hash",
    fingerprint,
  };

  // Optional overlay: resolve the REAL product version from a separate feed and
  // use it as the label instead of the Last-Modified date. This NEVER touches
  // `fingerprint` or `versionStrategy`, so change detection stays fingerprint-
  // driven (the version only labels; the fingerprint decides when to download).
  if (entry.versionSource) {
    const vs = entry.versionSource;
    const resolver = RESOLVERS[vs.source];
    const label = entry.name || entry.id;
    if (!resolver) {
      logger.warn(
        `${label}: versionSource.source "${vs.source}" is not a known resolver ` +
          `(scrape|github|json-feed); falling back to Last-Modified date ${dateVersion}.`
      );
    } else {
      try {
        // Shim entry: the resolver reads its own option fields off this object.
        // id carries through for the resolver's error messages. `versionOnly`
        // signals that only the version string is needed (the download stays the
        // direct `url`), so a resolver must not fail for lack of a downloadable
        // asset — relevant to the github resolver for repos that tag releases
        // but ship binaries off-GitHub (e.g. aws/amazon-ssm-agent).
        const shimEntry = Object.assign({ id: entry.id, versionOnly: true }, vs);
        const resolved = await resolver.resolveLatest(shimEntry);
        const realVersion = resolved && resolved.version ? String(resolved.version).trim() : "";
        if (realVersion) {
          result.version = realVersion;
          result.realVersion = true;
        } else {
          logger.warn(
            `${label}: versionSource resolved an empty version; ` +
              `falling back to Last-Modified date ${dateVersion}.`
          );
        }
      } catch (err) {
        logger.warn(
          `${label}: versionSource failed (${err.message}); ` +
            `falling back to Last-Modified date ${dateVersion}.`
        );
      }
    }
  }

  return result;
}

module.exports = { resolveLatest };
