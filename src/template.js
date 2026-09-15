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

module.exports = { buildVersionVars, applyTemplate };
