"use strict";

const https = require("https");
const { assertSafeUrl } = require("../url-guard");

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

    // SSRF guard: validate the URL (and each redirect target, since this
    // recurses on res.headers.location) before opening the connection.
    assertSafeUrl(url)
      .then(() => {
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
      })
      .catch(reject);
  });
}

const { compareSemver } = require("./json-feed");
const { versionMatches } = require("../template");

function tagToVersion(tag) {
  return String(tag || "").replace(/^v/i, "").trim();
}

/**
 * Resolve the latest STABLE release for a GitHub-hosted software entry.
 *
 * By default (selectLatest: "github-latest") this uses GitHub's /releases/latest
 * endpoint — the release the maintainer marked "Latest" — which excludes
 * pre-releases and drafts.
 *
 * Set selectLatest: "max-semver" to instead list all releases and pick the
 * HIGHEST version by semantic version. This guarantees the true latest even if
 * a maintainer mismarks "Latest" (e.g. publishes a patch to an old line), at
 * the cost of an extra API call. Pre-releases/drafts are still excluded.
 *
 * @param {object} entry - software config entry ({ repo, assetPattern, selectLatest, ... })
 * @returns {Promise<{version: string, assetName: string, downloadUrl: string, publishedAt: string, releaseUrl: string}>}
 */
async function resolveLatest(entry) {
  if (!entry.repo) {
    throw new Error(`GitHub source for "${entry.id}" requires a "repo" field.`);
  }

  let release;
  if (entry.selectLatest === "max-semver") {
    const listUrl = `https://api.github.com/repos/${entry.repo}/releases?per_page=100`;
    const releases = await httpsGetJson(listUrl);
    const stable = (Array.isArray(releases) ? releases : []).filter(
      (r) =>
        r &&
        !r.prerelease &&
        !r.draft &&
        (r.tag_name || r.name) &&
        // Pin to a major/minor line when configured (latest patch within it).
        versionMatches(tagToVersion(r.tag_name || r.name), entry.versionConstraint)
    );
    if (stable.length === 0) {
      throw new Error(
        `No stable releases found for ${entry.repo}` +
          (entry.versionConstraint
            ? ` matching version constraint ${JSON.stringify(entry.versionConstraint)}.`
            : ".")
      );
    }
    stable.sort((a, b) =>
      compareSemver(tagToVersion(b.tag_name || b.name), tagToVersion(a.tag_name || a.name))
    );
    release = stable[0]; // highest version
  } else {
    const apiUrl = `https://api.github.com/repos/${entry.repo}/releases/latest`;
    release = await httpsGetJson(apiUrl);
    if (release.prerelease || release.draft) {
      throw new Error(
        `Latest release for ${entry.repo} is a pre-release/draft; skipping (stable only).`
      );
    }
  }

  const version = tagToVersion(release.tag_name || release.name);
  if (!version) {
    throw new Error(`Could not determine version for ${entry.repo}.`);
  }

  // Version-only resolution: the caller just needs the version string, not a
  // downloadable asset (e.g. a `direct` entry using this repo as a
  // `versionSource` to label its own fixed download URL, or a repo like
  // aws/amazon-ssm-agent that tags releases but ships binaries off-GitHub).
  // Mirrors the scrape/json-feed resolvers' version-only return shape. This
  // branch is never taken by normal download entries (they don't set the flag),
  // so their asset requirement is unchanged.
  if (entry.versionOnly) {
    return {
      version,
      assetName: null,
      downloadUrl: null,
      publishedAt: release.published_at,
      releaseUrl: release.html_url,
    };
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  if (assets.length === 0) {
    throw new Error(`Release ${version} for ${entry.repo} has no downloadable assets.`);
  }

  // Match the desired installer asset.
  let asset;
  if (entry.assetPattern) {
    const re = new RegExp(entry.assetPattern, "i");  // nosemgrep: eslint.detect-non-literal-regexp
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
