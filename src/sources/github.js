"use strict";

const https = require("https");

/**
 * Perform an HTTPS GET request that follows redirects and returns the raw body.
 * Used for the GitHub REST API (JSON responses).
 */
function httpsGetJson(url) {
  return new Promise((resolve, reject) => {
    const options = {
      headers: {
        // GitHub API requires a User-Agent header.
        "User-Agent": "software-fetcher",
        Accept: "application/vnd.github+json",
      },
    };

    https
      .get(url, options, (res) => {
        const { statusCode } = res;

        if (statusCode === 301 || statusCode === 302) {
          res.resume();
          return resolve(httpsGetJson(res.headers.location));
        }

        if (statusCode !== 200) {
          res.resume();
          return reject(
            new Error(`GitHub API request failed. Status: ${statusCode} for ${url}`)
          );
        }

        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(new Error(`Failed to parse GitHub API response: ${err.message}`));
          }
        });
      })
      .on("error", reject);
  });
}

/**
 * Resolve the latest STABLE release for a GitHub-hosted software entry.
 *
 * GitHub's /releases/latest endpoint returns the most recent NON-prerelease,
 * NON-draft release, which is exactly what "stable, no betas or alphas" means.
 *
 * @param {object} entry - software config entry ({ repo, assetPattern, ... })
 * @returns {Promise<{version: string, assetName: string, downloadUrl: string, publishedAt: string, releaseUrl: string}>}
 */
async function resolveLatest(entry) {
  if (!entry.repo) {
    throw new Error(`GitHub source for "${entry.id}" requires a "repo" field.`);
  }

  const apiUrl = `https://api.github.com/repos/${entry.repo}/releases/latest`;
  const release = await httpsGetJson(apiUrl);

  if (release.prerelease || release.draft) {
    throw new Error(
      `Latest release for ${entry.repo} is a pre-release/draft; skipping (stable only).`
    );
  }

  const version = (release.tag_name || release.name || "").replace(/^v/i, "").trim();
  if (!version) {
    throw new Error(`Could not determine version for ${entry.repo}.`);
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  if (assets.length === 0) {
    throw new Error(`Release ${version} for ${entry.repo} has no downloadable assets.`);
  }

  // Match the desired installer asset.
  let asset;
  if (entry.assetPattern) {
    const re = new RegExp(entry.assetPattern, "i");
    asset = assets.find((a) => re.test(a.name));
  }
  // Fallback: first .exe asset, then first asset.
  if (!asset) {
    asset = assets.find((a) => /\.exe$/i.test(a.name)) || assets[0];
  }

  if (!asset || !asset.browser_download_url) {
    throw new Error(
      `No matching installer asset found for ${entry.repo} (pattern: ${entry.assetPattern || "none"}).`
    );
  }

  return {
    version,
    assetName: asset.name,
    downloadUrl: asset.browser_download_url,
    publishedAt: release.published_at,
    releaseUrl: release.html_url,
  };
}

module.exports = { resolveLatest };
