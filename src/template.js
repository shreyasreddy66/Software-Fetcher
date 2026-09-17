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

module.exports = { buildVersionVars, applyTemplate, appendVersion };
