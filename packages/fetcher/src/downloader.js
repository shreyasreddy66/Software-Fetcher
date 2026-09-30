"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const { assertSafeUrl } = require("./url-guard");
const { sanitizeFilename } = require("./template");

/**
 * Download a file to a destination path, following redirects.
 * GitHub asset URLs redirect to a signed storage URL, so redirect handling
 * is required. Downloads to a temporary .part file then renames on success.
 *
 * @returns {Promise<{filePath: string, bytes: number}>}
 */
function downloadFile(url, destPath, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      return reject(new Error("Too many redirects while downloading."));
    }

    const tmpPath = destPath + ".part";
    const options = {
      headers: { "User-Agent": "software-fetcher" },
    };

    // SSRF guard: validate the URL (and every redirect hop, since this recurses
    // on res.headers.location) before opening the connection.
    assertSafeUrl(url)
      .then(() => {
        // Pick the right client based on the URL scheme so http:// redirect
        // targets (e.g. some mirror links) are followed correctly.
        const client = url.startsWith("http://") ? http : https;

        client
          .get(url, options, (res) => {
            const { statusCode } = res;

            if (statusCode === 301 || statusCode === 302 || statusCode === 307 || statusCode === 308) {
              res.resume();
              return resolve(downloadFile(res.headers.location, destPath, redirectCount + 1));
            }

            if (statusCode !== 200) {
              res.resume();
              return reject(new Error(`Download failed. HTTP status ${statusCode} for ${url}`));
            }

            const fileStream = fs.createWriteStream(tmpPath);  // nosemgrep: eslint.detect-non-literal-fs-filename
            let bytes = 0;

            res.on("data", (chunk) => (bytes += chunk.length));
            res.pipe(fileStream);

            fileStream.on("finish", () => {
              fileStream.close(() => {
                try {
                  fs.renameSync(tmpPath, destPath);  // nosemgrep: eslint.detect-non-literal-fs-filename
                  resolve({ filePath: destPath, bytes });
                } catch (err) {
                  reject(err);
                }
              });
            });

            fileStream.on("error", (err) => {
              fs.unlink(tmpPath, () => reject(err));  // nosemgrep: eslint.detect-non-literal-fs-filename
            });
          })
          .on("error", (err) => {
            fs.unlink(tmpPath, () => reject(err));  // nosemgrep: eslint.detect-non-literal-fs-filename
          });
      })
      .catch(reject);
  });
}

/**
 * Ensure the download directory exists, then download the asset into it.
 * Skips the download if a file with the same name already exists.
 *
 * @returns {Promise<{filePath: string, bytes: number, skipped: boolean}>}
 */
async function fetchAsset(downloadDir, assetName, downloadUrl) {
  if (!fs.existsSync(downloadDir)) {  // nosemgrep: eslint.detect-non-literal-fs-filename
    fs.mkdirSync(downloadDir, { recursive: true });  // nosemgrep: eslint.detect-non-literal-fs-filename
  }

  // Sanitize the asset name to a single safe path segment so a crafted config
  // value can't traverse out of downloadDir (CWE-22).
  const destPath = path.join(downloadDir, sanitizeFilename(assetName));

  if (fs.existsSync(destPath)) {  // nosemgrep: eslint.detect-non-literal-fs-filename
    const stat = fs.statSync(destPath);  // nosemgrep: eslint.detect-non-literal-fs-filename
    return { filePath: destPath, bytes: stat.size, skipped: true };
  }

  const result = await downloadFile(downloadUrl, destPath);
  return { ...result, skipped: false };
}

const STAGING_DIR = path.join(__dirname, "..", "state", "staging");

/**
 * Download an asset once into a private staging directory. The caller then
 * ships it to one or more destinations (folder, Nexus, ...) and cleans it up.
 *
 * @returns {Promise<{stagedPath: string, bytes: number}>}
 */
async function stageAsset(assetName, downloadUrl) {
  // Each download gets its OWN unique subdirectory under staging. This makes
  // concurrent stages of the same asset impossible to collide (each has its own
  // <asset> and <asset>.part), even if two fetch cycles ever overlap — the
  // .part -> final rename can never race another cycle's file.
  const unique = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const stageDir = path.join(STAGING_DIR, unique);
  fs.mkdirSync(stageDir, { recursive: true });  // nosemgrep: eslint.detect-non-literal-fs-filename

  // Sanitize the asset name to a single safe path segment so a crafted config
  // value can't traverse out of the staging dir (CWE-22).
  const stagedPath = path.join(stageDir, sanitizeFilename(assetName));
  const result = await downloadFile(downloadUrl, stagedPath);
  return { stagedPath, bytes: result.bytes };
}

/**
 * Remove a staged file and its unique staging subdirectory (best effort;
 * ignores errors). Falls back to just unlinking the file if it isn't in a
 * dedicated subdir (e.g. legacy paths).
 */
function cleanupStaged(stagedPath) {
  try {
    if (!stagedPath) return;
    const dir = path.dirname(stagedPath);
    // Only remove the parent dir when it's a unique staging subdir (i.e. a
    // direct child of STAGING_DIR), never STAGING_DIR itself.
    if (path.dirname(dir) === STAGING_DIR && dir !== STAGING_DIR) {
      fs.rmSync(dir, { recursive: true, force: true });
    } else if (fs.existsSync(stagedPath)) {  // nosemgrep: eslint.detect-non-literal-fs-filename
      fs.unlinkSync(stagedPath);  // nosemgrep: eslint.detect-non-literal-fs-filename
    }
  } catch (_) {
    /* ignore */
  }
}

module.exports = { fetchAsset, downloadFile, stageAsset, cleanupStaged, STAGING_DIR };
