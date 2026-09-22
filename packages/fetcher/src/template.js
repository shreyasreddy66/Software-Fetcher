"use strict";

/**
 * Build the set of substitution variables derived from a version string.
 * Lets config templates reference common transforms without custom code:
 *
 *   ${version}       full version as extracted, e.g. "24.09" or "v26.8.2"
 *   ${versionPlain}  version with a leading "v" stripped, e.g. "26.8.2"
 *   ${versionDigits} only digits, dots removed, e.g. "2409" (7-Zip URLs)
 *   ${versionMajor}  first numeric segment, e.g. "24"
 *   ${versionMinor}  first two numeric segments, e.g. "24.09" or "2.10" (GIMP)
 */
function buildVersionVars(version) {
  const v = String(version).trim();
  const plain = v.replace(/^v/i, "");
  const segments = plain.split(".");
  return {
    version: v,
    versionPlain: plain,
    versionDigits: plain.replace(/\D/g, ""),
    versionMajor: segments[0] || plain,
    versionMinor: segments.slice(0, 2).join(".") || plain,
  };
}

/**
 * Replace ${key} placeholders in a template using the provided vars.
 * Unknown placeholders are left intact.
 */
function applyTemplate(tpl, vars) {
  return String(tpl).replace(/\$\{(\w+)\}/g, (m, key) =>
    key in vars ? vars[key] : m
  );
}

/**
 * Test whether a version string satisfies a version constraint, used to pin an
 * entry to a specific major (or major.minor) release line so the fetcher tracks
 * the latest PATCH within that line rather than the newest version overall.
 *
 * A constraint is an object with any of:
 *   { "major": 9 }            -> first numeric segment must equal 9
 *   { "minor": "10.1" }       -> first two segments must equal "10.1"
 *   { "prefix": "1.8" }       -> versionPlain must start with "1.8"
 *   { "regex": "^20\\." }     -> versionPlain must match this regex
 *
 * A leading "v" is ignored. When constraint is null/undefined every version
 * passes (no pinning). Combine keys with AND (all must hold).
 */
function versionMatches(version, constraint) {
  if (!constraint || typeof constraint !== "object") return true;
  const vars = buildVersionVars(version);

  if (constraint.major != null && String(vars.versionMajor) !== String(constraint.major)) {
    return false;
  }
  if (constraint.minor != null && String(vars.versionMinor) !== String(constraint.minor)) {
    return false;
  }
  if (constraint.prefix != null && !vars.versionPlain.startsWith(String(constraint.prefix))) {
    return false;
  }
  if (constraint.regex != null) {
    try {
      if (!new RegExp(constraint.regex).test(vars.versionPlain)) return false;
    } catch (_) {
      return false;
    }
  }
  return true;
}

/**
 * Insert the version into a filename, before the extension, unless the version
 * is already present. Multi-part extensions like ".tar.gz" are preserved.
 *
 *   appendVersion("AmazonSSMAgentSetup.exe", "1.2.3")        -> "AmazonSSMAgentSetup_1.2.3.exe"
 *   appendVersion("AmazonSSMAgentSetup.exe", "1.2.3", "-")   -> "AmazonSSMAgentSetup-1.2.3.exe"
 *   appendVersion("Firefox-Setup-156.0.exe", "156.0")       -> "Firefox-Setup-156.0.exe" (unchanged)
 *   appendVersion("noext", "1.2.3")                          -> "noext_1.2.3"
 *
 * @param {string} fileName  the base filename
 * @param {string} version   the version to insert
 * @param {string} [sep="_"] separator between the stem and the version
 * @returns {string}
 */
function appendVersion(fileName, version, sep = "_") {
  const name = String(fileName);
  const v = String(version || "").trim();
  if (!v) return name;

  // Sanitize version for use in a filename (Windows-illegal chars -> "-").
  const safe = v.replace(/[\\/:*?"<>|\s]+/g, "-");

  // Already present? Leave it alone (avoids Foo-1.2.3_1.2.3.exe).
  if (name.includes(safe) || name.includes(v)) return name;

  // Split off a (possibly multi-part) extension so the version lands on the stem.
  const m = name.match(/^(.*?)((?:\.[A-Za-z0-9]+)+)$/);
  if (!m) return `${name}${sep}${safe}`; // no extension
  const [, stem, ext] = m;
  return `${stem}${sep}${safe}${ext}`;
}

/**
 * Parse a human-friendly duration into milliseconds.
 *
 * Accepts a number of unit tokens, e.g.:
 *   "30 days", "1 month", "6 weeks", "90d", "2y", "12 hours", "1w"
 * Units (with common abbreviations):
 *   s/sec/second, m/min/minute, h/hr/hour, d/day, w/week,
 *   mo/month (~30 days), y/year (~365 days)
 * A bare number is treated as days. Returns null if it can't be parsed.
 *
 * Note: month/year use fixed 30/365-day approximations — fine for coarse
 * retention windows (this is not calendar arithmetic).
 */
function parseDuration(value) {
  if (value == null) return null;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;

  const SEC = 1000;
  const MIN = 60 * SEC;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const WEEK = 7 * DAY;
  const MONTH = 30 * DAY;
  const YEAR = 365 * DAY;

  // Bare number -> days.
  if (/^\d+(\.\d+)?$/.test(raw)) {
    return Math.round(parseFloat(raw) * DAY);
  }

  const m = raw.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = m[2];

  // Order matters: check "mo"/"month" before the single-letter "m" (minutes).
  if (/^(mo|mon|month|months)$/.test(unit)) return Math.round(n * MONTH);
  if (/^(y|yr|yrs|year|years)$/.test(unit)) return Math.round(n * YEAR);
  if (/^(w|wk|wks|week|weeks)$/.test(unit)) return Math.round(n * WEEK);
  if (/^(d|day|days)$/.test(unit)) return Math.round(n * DAY);
  if (/^(h|hr|hrs|hour|hours)$/.test(unit)) return Math.round(n * HOUR);
  if (/^(m|min|mins|minute|minutes)$/.test(unit)) return Math.round(n * MIN);
  if (/^(s|sec|secs|second|seconds)$/.test(unit)) return Math.round(n * SEC);
  return null;
}

module.exports = {
  buildVersionVars,
  applyTemplate,
  appendVersion,
  versionMatches,
  parseDuration,
};
