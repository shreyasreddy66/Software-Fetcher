"use strict";

const fs = require("fs");
const path = require("path");

/**
 * Minimal .env loader (zero dependencies).
 *
 * Reads KEY=value lines from a .env file in the project root and copies them
 * into process.env. Real environment variables ALWAYS win — a value already
 * set in the environment is never overwritten by the file. This lets the daily
 * Scheduled Task pick up SMTP/Nexus settings from .env automatically (the task
 * doesn't inherit a shell's exported vars), while still allowing an explicit
 * env var to override for a one-off run.
 *
 * Supported syntax:
 *   KEY=value
 *   KEY="quoted value"        (surrounding single/double quotes are stripped)
 *   # comment lines and blank lines are ignored
 *   export KEY=value          (a leading "export " is tolerated)
 */
function loadEnv(rootDir) {
  const file = path.join(rootDir || path.join(__dirname, ".."), ".env");
  if (!fs.existsSync(file)) return { loaded: false, count: 0 };  // nosemgrep: eslint.detect-non-literal-fs-filename

  let count = 0;
  const text = fs.readFileSync(file, "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const withoutExport = line.replace(/^export\s+/, "");
    const eq = withoutExport.indexOf("=");
    if (eq === -1) continue;

    const key = withoutExport.slice(0, eq).trim();
    if (!key) continue;

    let value = withoutExport.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
      count += 1;
    }
  }

  return { loaded: true, count };
}

module.exports = { loadEnv };
