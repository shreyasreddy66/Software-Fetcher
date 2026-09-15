"use strict";

const path = require("path");
const http = require("../http");

/**
 * "direct" source: a stable, usually UNVERSIONED download URL (e.g. AWS CLI,
 * VC++ redistributables, VS Code, Edge WebView2, SSM Agent, CloudWatch Agent).
 *
 * Because these URLs always point at "latest", there is often no version
 * number to read. Change detection therefore falls back to a fingerprint built
 * from the server's ETag / Last-Modified / Content-Length headers.
 *
 * Config fields:
 *   url          (required) the stable download URL
 *   assetName    (optional) filename to save as; defaults to URL basename
 *   version      (optional) a static/explicit version label for display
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
  const version =
    entry.version ||
    (h["last-modified"] ? new Date(h["last-modified"]).toISOString().slice(0, 10) : null) ||
    "latest";

  return {
    version,
    assetName,
    downloadUrl: entry.url,
    versionStrategy: "content-hash",
    fingerprint,
  };
}

module.exports = { resolveLatest };
