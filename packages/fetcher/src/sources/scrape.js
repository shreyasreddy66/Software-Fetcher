"use strict";

const path = require("path");
const http = require("../http");

const { buildVersionVars, applyTemplate, versionMatches } = require("../template");

function compareSemverDesc(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * "scrape" source: fetch an HTML/text page and extract a version with a regex.
 * More fragile than an API — the page layout can change — so it's a last
 * resort for vendors with no version feed (FileZilla, GIMP, pgAdmin, PuTTY,
 * 7-Zip).
 *
 * Config fields:
 *   versionUrl    (required) page to scrape
 *   versionRegex  (required) regex with a capture group for the version,
 *                 e.g. "FileZilla_([0-9.]+)_win64"
 *   downloadUrl   (required) template using ${version}
 *   assetName     (optional) template; defaults to URL basename
 */
async function resolveLatest(entry) {
  if (!entry.versionUrl) {
    throw new Error(`scrape source for "${entry.id}" requires "versionUrl".`);
  }
  if (!entry.versionRegex) {
    throw new Error(`scrape source for "${entry.id}" requires "versionRegex".`);
  }
  // downloadUrl is optional: when omitted, resolves the version only.

  const html = await http.getText(entry.versionUrl);

  let version;
  if (entry.pickMax) {
    // Find ALL matches and pick the highest version. Useful for directory
    // index pages that list every version (e.g. pgAdmin's FTP listing).
    const reAll = new RegExp(entry.versionRegex, "gi");  // nosemgrep: eslint.detect-non-literal-regexp
    const found = [];
    let m;
    while ((m = reAll.exec(html)) !== null) {
      found.push((m[1] || m[0]).trim());
      if (m.index === reAll.lastIndex) reAll.lastIndex++;
    }
    if (found.length === 0) {
      throw new Error(
        `scrape: version regex /${entry.versionRegex}/ found no matches on ${entry.versionUrl}.`
      );
    }
    // Pin to a major/minor line when configured (latest patch within it).
    const eligible = found.filter((v) => versionMatches(v, entry.versionConstraint));
    if (eligible.length === 0) {
      throw new Error(
        `scrape: no version on ${entry.versionUrl} matched constraint ${JSON.stringify(
          entry.versionConstraint
        )}.`
      );
    }
    eligible.sort(compareSemverDesc);
    version = eligible[0];
  } else {
    const re = new RegExp(entry.versionRegex, entry.versionRegexFlags || "i");  // nosemgrep: eslint.detect-non-literal-regexp
    const match = html.match(re);
    if (!match) {
      throw new Error(
        `scrape: version regex /${entry.versionRegex}/ did not match on ${entry.versionUrl}.`
      );
    }
    version = (match[1] || match[0]).trim();
  }
  version = version.trim();
  if (!version) {
    throw new Error(`scrape: matched but extracted an empty version for "${entry.id}".`);
  }

  if (!entry.downloadUrl) {
    return { version, assetName: null, downloadUrl: null };
  }

  const vars = buildVersionVars(version);
  const downloadUrl = applyTemplate(entry.downloadUrl, vars);
  const assetName = entry.assetName
    ? applyTemplate(entry.assetName, vars)
    : path.basename(new URL(downloadUrl).pathname);

  return { version, assetName, downloadUrl };
}

module.exports = { resolveLatest };
