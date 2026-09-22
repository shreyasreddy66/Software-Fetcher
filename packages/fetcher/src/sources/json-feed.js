"use strict";

const path = require("path");
const http = require("../http");

/**
 * Read a value from a nested object using a simple dot/bracket path.
 * Supports keys and array indices, e.g.:
 *   "LATEST_FIREFOX_VERSION"
 *   "releases.0.version"
 *   "channels[0].latest"
 */
function readPath(obj, pathStr) {
  // An empty/omitted path refers to the document root itself.
  if (!pathStr) return obj;
  const parts = pathStr
    .replace(/\[(\w+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * If the config provides a findLatest spec, scan an array to pick an element.
 * Spec shape:
 *   { arrayPath, where: { field: value, ... }, pick: "first" | "max-semver",
 *     versionField }
 *
 * Use pick "max-semver" to get the TRUE latest by semantic version (the highest
 * version), rather than "first" which trusts the feed's ordering. max-semver is
 * what prevents a downgrade when a vendor publishes an older line's point
 * release after a newer one (e.g. v24.2 then v23.5).
 */
function selectFromArray(json, spec) {
  const arr = readPath(json, spec.arrayPath);
  if (!Array.isArray(arr)) {
    throw new Error(`json-feed: arrayPath "${spec.arrayPath}" is not an array.`);
  }

  let candidates = arr;
  if (spec.where && typeof spec.where === "object") {
    candidates = candidates.filter((el) =>
      Object.entries(spec.where).every(([k, v]) => {
        const actual = readPath(el, k);
        // Special sentinels for common non-equality checks.
        if (v === "__truthy__") return Boolean(actual);
        if (v === "__falsy__") return !actual;
        return actual === v;
      })
    );
  }

  if (candidates.length === 0) {
    throw new Error("json-feed: no array element matched the 'where' filter.");
  }

  const pick = spec.pick || "first";
  if (pick === "max-semver") {
    candidates = candidates.slice().sort((a, b) => {
      const av = String(readPath(a, spec.versionField) || "");
      const bv = String(readPath(b, spec.versionField) || "");
      return compareSemver(bv, av); // descending -> highest first
    });
  }
  return candidates[0];
}

function compareSemver(a, b) {
  // Strip a leading "v" (e.g. Node's "v24.21.0") so the first numeric segment
  // isn't lost to NaN, which would corrupt the comparison.
  const parts = (s) =>
    String(s)
      .trim()
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .map((n) => parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

const { buildVersionVars, applyTemplate } = require("../template");

/**
 * "json-feed" source: fetch a JSON document, extract a version, and build the
 * download URL and asset name from templates.
 *
 * Config fields:
 *   versionUrl    (required) URL of the JSON document
 *   versionField  version location via dot-path (used when not using findLatest)
 *   findLatest    (optional) array-selection spec (see selectFromArray)
 *   downloadUrl   (required) template, e.g.
 *                 "https://.../Firefox%20Setup%20${version}.exe"
 *   assetName     (optional) template; defaults to URL basename
 */
async function resolveLatest(entry) {
  if (!entry.versionUrl) {
    throw new Error(`json-feed source for "${entry.id}" requires "versionUrl".`);
  }
  // downloadUrl is optional: when omitted, this resolves the version only
  // (used for "version-only detection" of non-downloadable/manual software).

  const json = await http.getJson(entry.versionUrl);

  let version;
  if (entry.findLatest) {
    const el = selectFromArray(json, entry.findLatest);
    version = readPath(el, entry.findLatest.versionField);
  } else {
    version = readPath(json, entry.versionField);
  }

  version = version != null ? String(version).trim() : "";
  if (!version) {
    throw new Error(`json-feed: could not extract version for "${entry.id}".`);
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

module.exports = {
  resolveLatest,
  compareSemver,
  __test: { readPath, compareSemver },
};
