"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { sanitizePathSegment } = require("../template");

const PROJECT_ROOT = path.join(__dirname, "..", "..");

/**
 * Resolve a configured folder path into an absolute, portable path.
 * Same rules as the legacy downloadDir: "", "~", "${cwd}", relative, absolute.
 * The DOWNLOAD_DIR env var overrides when this is the primary folder.
 */
function resolvePath(configured, allowEnvOverride) {
  let value =
    (allowEnvOverride && process.env.DOWNLOAD_DIR) || configured || "";
  value = String(value).trim();

  if (!value) return path.join(PROJECT_ROOT, "downloads");
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  value = value.replace(/\$\{cwd\}/g, PROJECT_ROOT);
  if (path.isAbsolute(value)) return path.normalize(value);
  return path.resolve(PROJECT_ROOT, value);
}

/**
 * Folder destination: copies the staged file into a local/UNC folder, under a
 * per-app subfolder to mirror the Nexus layout (<dir>/<app>/<file>).
 *
 * dest config: { type: "folder", path: "", envOverride: true, subfolders: true }
 *   - subfolders (default true): put each download in its own <app> folder.
 *     Set false for a flat folder with every installer side by side.
 *
 * @param {object} dest        destination config
 * @param {object} artifact    { app, nexusApp, version, assetName, stagedPath }
 * @returns {Promise<{ok:boolean, location:string, link:string|null}>}
 */
async function deliver(dest, artifact) {
  const baseDir = resolvePath(dest.path, dest.envOverride !== false);

  // Per-app subfolder (same name used for Nexus): nexusApp, else the id.
  // Sanitize to a single safe segment so a crafted config value can't traverse
  // out of baseDir (CWE-22).
  const appFolder = sanitizePathSegment(artifact.nexusApp || artifact.app, "app");
  const dir =
    dest.subfolders === false ? baseDir : path.join(baseDir, appFolder);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const destPath = path.join(dir, sanitizePathSegment(artifact.assetName));
  fs.copyFileSync(artifact.stagedPath, destPath);

  return {
    ok: true,
    location: destPath,
    // A file:// link to the delivered file (shown in the run report/status).
    link: "file:///" + destPath.replace(/\\/g, "/"),
  };
}

module.exports = { deliver, resolvePath };
