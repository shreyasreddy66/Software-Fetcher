"use strict";

const path = require("path");
const http = require("../http");

/**
 * "sourceforge" source: uses a project's best_release.json API to find the
 * recommended download, preferring the Windows platform release.
 *
 * Reliable for projects hosted on SourceForge (WinSCP, PyScripter, ...).
 *
 * Config fields:
 *   project       (required) SourceForge project slug, e.g. "winscp"
 *   versionRegex  (optional) regex with a capture group to pull the version
 *                 out of the filename; defaults to the first x.y[.z] sequence
 *   assetPattern  (optional) if the preferred release filename doesn't match,
 *                 this is currently informational (SF picks the default file)
 */
async function resolveLatest(entry) {
  if (!entry.project) {
    throw new Error(`sourceforge source for "${entry.id}" requires a "project" field.`);
  }

  const url = `https://sourceforge.net/projects/${entry.project}/best_release.json`;
  const data = await http.getJson(url);

  // Prefer the explicit Windows platform release; fall back to the default.
  const rel =
    (data.platform_releases && data.platform_releases.windows) || data.release;

  if (!rel || !rel.filename) {
    throw new Error(`sourceforge: no release info for project "${entry.project}".`);
  }

  // filename looks like "/WinSCP/6.5.7/WinSCP-6.5.7-Setup.exe"
  const assetName = path.basename(rel.filename);

  const re = new RegExp(entry.versionRegex || "([0-9]+(?:\\.[0-9]+)+)");  // nosemgrep: eslint.detect-non-literal-regexp
  const m = assetName.match(re);
  const version = m ? m[1] || m[0] : rel.date || "latest";

  // Prefer the canonical HTTPS .../files/.../download URL (redirects to a
  // mirror). The platform_releases `url` is often an http:// mirror link,
  // which our HTTPS-only downloader can't follow, so build the https form.
  const downloadUrl = `https://sourceforge.net/projects/${entry.project}/files${rel.filename}/download`;

  return {
    version,
    assetName,
    downloadUrl,
    publishedAt: rel.date,
  };
}

module.exports = { resolveLatest };
