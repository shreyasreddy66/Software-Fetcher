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
  const feed = await http.getJson(feedUrl);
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

      const qfe = patch.QFE_ID || patch.Name || "";
      const key = `${version}:${qfe}`;
      if (seen.has(key)) continue;
      seen.add(key);

      patches.push({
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
      });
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

module.exports = { resolveLatest, __test: { toList, productsMatch, platformMatches } };
