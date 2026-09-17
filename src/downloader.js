"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");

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

        const fileStream = fs.createWriteStream(tmpPath);
        let bytes = 0;

        res.on("data", (chunk) => (bytes += chunk.length));
        res.pipe(fileStream);

        fileStream.on("finish", () => {
          fileStream.close(() => {
            try {
              fs.renameSync(tmpPath, destPath);
              resolve({ filePath: destPath, bytes });
            } catch (err) {
              reject(err);
            }
          });
        });

        fileStream.on("error", (err) => {
          fs.unlink(tmpPath, () => reject(err));
        });
      })
      .on("error", (err) => {
        fs.unlink(tmpPath, () => reject(err));
      });
  });
}

/**
 * Ensure the download directory exists, then download the asset into it.
 * Skips the download if a file with the same name already exists.
 *
 * @returns {Promise<{filePath: string, bytes: number, skipped: boolean}>}
 */
async function fetchAsset(downloadDir, assetName, downloadUrl) {
  if (!fs.existsSync(downloadDir)) {
    fs.mkdirSync(downloadDir, { recursive: true });
  }

  const destPath = path.join(downloadDir, assetName);

  if (fs.existsSync(destPath)) {
    const stat = fs.statSync(destPath);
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
  if (!fs.existsSync(STAGING_DIR)) {
    fs.mkdirSync(STAGING_DIR, { recursive: true });
  }
  const stagedPath = path.join(STAGING_DIR, assetName);
  const result = await downloadFile(downloadUrl, stagedPath);
  return { stagedPath, bytes: result.bytes };
}

/**
 * Remove a staged file (best effort; ignores errors).
 */
function cleanupStaged(stagedPath) {
  try {
    if (stagedPath && fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath);
  } catch (_) {
    /* ignore */
  }
}

module.exports = { fetchAsset, downloadFile, stageAsset, cleanupStaged, STAGING_DIR };
