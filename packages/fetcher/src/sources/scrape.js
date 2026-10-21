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
/**
 * Resolve a version by scraping the configured page. Throws on any failure
 * path (page unreachable, regex no-match, empty version). Returns the existing
 * resolution object on success. This is the original, unchanged scrape
 * behavior — the exported `resolveLatest` wraps it to add the Esri
 * patch-feed fallback when configured.
 */
async function scrapeVersion(entry) {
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
    return { version, assetName: null, downloadUrl: null, versionSource: "scrape" };
  }

  const vars = buildVersionVars(version);
  const downloadUrl = applyTemplate(entry.downloadUrl, vars);
  const assetName = entry.assetName
    ? applyTemplate(entry.assetName, vars)
    : path.basename(new URL(downloadUrl).pathname);

  return { version, assetName, downloadUrl, versionSource: "scrape" };
}

/**
 * Public scrape resolver. Validates config, runs the HTML scrape, and — ONLY
 * for entries that declare `patchFallbackProduct` (the four Esri base-product
 * entries) — falls back to the newest individual patch from the Esri patch
 * feed when the scrape yields no version (no-match, unreachable, or empty).
 *
 * Precedence: a successful scrape ALWAYS wins and the feed is never fetched
 * (so e.g. ArcGIS Pro keeps showing its real GA version). The fallback runs
 * only on scrape failure, and only when configured. If no matching patch is
 * found (or the feed is unreachable), the ORIGINAL scrape error is re-thrown
 * so the orchestrator's existing catch records "unknown" (fail-soft, never a
 * crash). Non-Esri scrape entries (no `patchFallbackProduct`) are unchanged:
 * they throw exactly as before.
 */
async function resolveLatest(entry) {
  if (!entry.versionUrl) {
    throw new Error(`scrape source for "${entry.id}" requires "versionUrl".`);
  }
  if (!entry.versionRegex) {
    throw new Error(`scrape source for "${entry.id}" requires "versionRegex".`);
  }
  // downloadUrl is optional: when omitted, resolves the version only.

  try {
    return await scrapeVersion(entry);
  } catch (scrapeErr) {
    if (!entry.patchFallbackProduct) {
      throw scrapeErr; // non-Esri scrape entries: behave exactly as before.
    }
    // Esri base-product fallback: resolve the newest individual patch from the
    // feed for this product. Required lazily to avoid a load-time module cycle.
    let patch = null;
    try {
      const esriPatches = require("./esri-patches");
      patch = await esriPatches.fetchNewestPatchForProduct(entry.patchFallbackProduct, {
        feedUrl: entry.patchFeedUrl,
      });
    } catch (_feedErr) {
      // Feed unreachable — degrade to the original scrape failure (fail-soft).
      throw scrapeErr;
    }
    if (!patch) {
      // No matching patch — degrade to the original scrape failure (fail-soft).
      throw scrapeErr;
    }

    const label = patch.qfeId || patch.name;
    const version = patch.releaseDate ? `${label} (${patch.releaseDate})` : label;
    return {
      version,
      assetName: null,
      downloadUrl: null,
      versionSource: "patch-fallback",
      patchFallback: {
        qfeId: patch.qfeId || null,
        name: patch.name || null,
        releaseDate: patch.releaseDate || null,
        version,
        url: patch.url || null,
        fileUrl: (patch.files && patch.files[0]) || null,
      },
    };
  }
}

module.exports = { resolveLatest };
