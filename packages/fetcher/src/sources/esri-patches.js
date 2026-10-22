"use strict";

const http = require("../http");

const DEFAULT_FEED = "https://content.esri.com/patch_notification/patches.json";

/**
 * "esri-patches" source: reads Esri's public patch feed and returns the set of
 * patches matching the configured products/versions/platform. Unlike other
 * sources (which resolve a single latest version), an Esri product/version has
 * MANY patches, and we want to be alerted when a NEW patch appears — including
 * patch/QFE-level releases. So this returns a `patches` array and marks the
 * resolution with versionStrategy "patch-set" so the orchestrator diffs by
 * patch id instead of comparing a single version string.
 *
 * Detection only — it never downloads. (The bash scripts in scripts/ own the
 * Nexus sync; this is the detect-and-alert layer.)
 *
 * Config fields:
 *   feedUrl      (optional) override the feed URL (default Esri's public feed)
 *   products     (required) array or comma-separated Esri product names to match
 *                against each patch's "Products" field (case-insensitive substring)
 *   versions     (required) array or comma-separated ArcGIS versions, e.g. ["11.5"]
 *   platform     (optional) "Linux" | "Windows" | "MacOS" | "All" (default "All")
 *   criticalOnly (optional) true -> only patches flagged Critical
 */

function toList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

function isTrueLike(value) {
  const v = String(value == null ? "" : value)
    .trim()
    .toLowerCase();
  return ["true", "yes", "y", "1", "critical", "security"].includes(v);
}

function platformMatches(patchPlatform, target) {
  const t = String(target || "all").toLowerCase();
  if (t === "all") return true;
  const p = String(patchPlatform || "").toLowerCase();
  if (p === "all" || p === "") return true;
  return p.includes(t);
}

function productsMatch(patchProducts, targets) {
  if (targets.length === 0) return true;
  const p = String(patchProducts || "").toLowerCase();
  return targets.some((t) => p.includes(t.toLowerCase()));
}

/**
 * Normalize a raw feed patch object (inside a version bucket) into the shape
 * the rest of the tool consumes. Shared by resolveLatest (the patch-set row)
 * and fetchNewestPatchForProduct (the base-product fallback) so both produce
 * identical patch objects.
 */
function normalizePatch(patch, version) {
  const qfe = patch.QFE_ID || patch.Name || "";
  const key = `${version}:${qfe}`;
  return {
    id: key, // stable identifier for diffing across runs
    qfeId: patch.QFE_ID || "",
    name: patch.Name || "",
    products: patch.Products || "",
    platform: patch.Platform || "",
    version,
    releaseDate: patch.ReleaseDate || "",
    critical: isTrueLike(patch.Critical),
    // Prefer the human-readable patch page; fall back to the first file.
    url: patch.url || (Array.isArray(patch.PatchFiles) ? patch.PatchFiles[0] : "") || "",
    files: Array.isArray(patch.PatchFiles) ? patch.PatchFiles : [],
  };
}

// Tiny module-level single-flight cache so the four base-product fallbacks plus
// the patch-set entry fetch the ~800KB feed once per cycle instead of up to
// five times. Correctness never depends on it; it only avoids redundant fetches
// within a short window. Keyed by feed URL.
const FEED_CACHE_TTL_MS = 60 * 1000;
const feedCache = new Map(); // url -> { at, promise }

function getFeed(feedUrl) {
  const url = feedUrl || DEFAULT_FEED;
  const now = Date.now();
  const cached = feedCache.get(url);
  if (cached && now - cached.at < FEED_CACHE_TTL_MS) {
    return cached.promise;
  }
  const promise = http.getJson(url).catch((err) => {
    // Don't cache a failed fetch — allow the next caller to retry.
    feedCache.delete(url);
    throw err;
  });
  feedCache.set(url, { at: now, promise });
  return promise;
}

/**
 * Resolve the NEWEST individual patch for a single base product from the Esri
 * feed, across ALL version buckets (NOT limited to any configured versions).
 * Used as a fallback by the scrape source when a base-product's HTML GA-version
 * scrape yields nothing. "Newest" = most recent ReleaseDate (MM/DD/YYYY) among
 * all patches whose Products string matches `productName` (case-insensitive
 * substring, via productsMatch).
 *
 * @param {string} productName  e.g. "ArcGIS Enterprise"
 * @param {{ feedUrl?: string }} [opts]
 * @returns {Promise<null | { id, qfeId, name, products, platform, version,
 *   releaseDate, critical, url, files }>} the newest matching patch, or null.
 */
async function fetchNewestPatchForProduct(productName, opts = {}) {
  const name = String(productName || "").trim();
  if (!name) return null;

  const feed = await getFeed(opts.feedUrl);
  const productBuckets = Array.isArray(feed.Product) ? feed.Product : [];

  const matches = [];
  for (const bucket of productBuckets) {
    const version = String(bucket.version || "");
    for (const patch of bucket.patches || []) {
      if (!productsMatch(patch.Products, [name])) continue;
      matches.push(normalizePatch(patch, version));
    }
  }

  if (matches.length === 0) return null;

  matches.sort((a, b) => parseDate(b.releaseDate) - parseDate(a.releaseDate));
  return matches[0];
}

/**
 * @returns {Promise<{
 *   versionStrategy: "patch-set",
 *   version: string,          // a human summary, e.g. "29 patches (11.5)"
 *   patches: Array<{ id, name, products, platform, version, releaseDate,
 *                    critical, url, files }>
 * }>}
 */
async function resolveLatest(entry) {
  const versions = toList(entry.versions);
  const products = toList(entry.products);
  const platform = entry.platform || "All";
  const criticalOnly = entry.criticalOnly === true;

  if (versions.length === 0) {
    throw new Error(`esri-patches "${entry.id}" requires "versions" (e.g. ["11.5"]).`);
  }
  if (products.length === 0) {
    throw new Error(`esri-patches "${entry.id}" requires "products".`);
  }

  const feedUrl = entry.feedUrl || DEFAULT_FEED;
  const feed = await getFeed(feedUrl);
  const productBuckets = Array.isArray(feed.Product) ? feed.Product : [];

  const patches = [];
  const seen = new Set(); // de-dupe by version + QFE_ID

  for (const bucket of productBuckets) {
    const version = String(bucket.version || "");
    if (!versions.includes(version)) continue;

    for (const patch of bucket.patches || []) {
      if (criticalOnly && !isTrueLike(patch.Critical)) continue;
      if (!platformMatches(patch.Platform, platform)) continue;
      if (!productsMatch(patch.Products, products)) continue;

      const normalized = normalizePatch(patch, version);
      if (seen.has(normalized.id)) continue;
      seen.add(normalized.id);

      patches.push(normalized);
    }
  }

  // Newest first by release date (MM/DD/YYYY) for nicer reporting.
  patches.sort((a, b) => parseDate(b.releaseDate) - parseDate(a.releaseDate));

  return {
    versionStrategy: "patch-set",
    version: `${patches.length} patch(es) [${versions.join(", ")}]`,
    patches,
  };
}

function parseDate(mdy) {
  const m = String(mdy || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return 0;
  return new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2])).getTime();
}

module.exports = {
  resolveLatest,
  fetchNewestPatchForProduct,
  __test: { toList, productsMatch, platformMatches, normalizePatch, getFeed },
};
