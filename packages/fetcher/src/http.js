"use strict";

const https = require("https");
const { assertSafeUrl } = require("./url-guard");

const DEFAULT_HEADERS = { "User-Agent": "software-fetcher" };

/**
 * HTTPS GET returning the raw response body as a string, following redirects.
 * Used by JSON-feed and scrape sources.
 *
 * @param {string} url
 * @param {object} [extraHeaders]
 * @returns {Promise<string>}
 */
function getText(url, extraHeaders = {}, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 6) {
      return reject(new Error(`Too many redirects for ${url}`));
    }

    // SSRF guard: block internal/metadata targets before the request goes out.
    assertSafeUrl(url)
      .then(() => {
        const options = { headers: Object.assign({}, DEFAULT_HEADERS, extraHeaders) };

        // nosemgrep: nodejs_scan.javascript-ssrf-rule-node_ssrf -- `url` is validated by
        // assertSafeUrl() above (and on every redirect hop), which rejects non-https
        // schemes and any host resolving to a private/loopback/link-local/metadata
        // address. The rule is purely syntactic (variable passed to https.get) and
        // cannot see the guard.
        https
          .get(url, options, (res) => {
            const { statusCode } = res;

            if (
              (statusCode === 301 ||
                statusCode === 302 ||
                statusCode === 303 ||
                statusCode === 307 ||
                statusCode === 308) &&
              res.headers.location
            ) {
              res.resume();
              const next = new URL(res.headers.location, url).toString();
              return resolve(getText(next, extraHeaders, redirectCount + 1));
            }

            if (statusCode !== 200) {
              res.resume();
              return reject(new Error(`Request failed. HTTP ${statusCode} for ${url}`));
            }

            let raw = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => (raw += chunk));
            res.on("end", () => resolve(raw));
          })
          .on("error", reject);
      })
      .catch(reject);
  });
}

/**
 * HTTPS GET returning parsed JSON.
 * @returns {Promise<any>}
 */
async function getJson(url, extraHeaders = {}) {
  const raw = await getText(url, extraHeaders);
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse JSON from ${url}: ${err.message}`);
  }
}

/**
 * Resolve the final URL after following redirects, and return the response
 * headers WITHOUT downloading the full body. Used by the "direct" source to
 * read Last-Modified / ETag / Content-Length of an unversioned download URL
 * for change detection.
 *
 * Uses a ranged GET (first byte only) rather than HEAD, because some CDNs do
 * not answer HEAD reliably.
 *
 * @returns {Promise<{finalUrl: string, headers: object}>}
 */
function headInfo(url, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 6) {
      return reject(new Error(`Too many redirects for ${url}`));
    }

    // SSRF guard: block internal/metadata targets before the request goes out.
    assertSafeUrl(url)
      .then(() => {
        const options = {
          headers: Object.assign({}, DEFAULT_HEADERS, { Range: "bytes=0-0" }),
        };

        // nosemgrep: nodejs_scan.javascript-ssrf-rule-node_ssrf -- `url` is validated by
        // assertSafeUrl() above (and on every redirect hop), which rejects non-https
        // schemes and any host resolving to a private/loopback/link-local/metadata
        // address. The rule is purely syntactic and cannot see the guard.
        const req = https.get(url, options, (res) => {
          const { statusCode } = res;

          if (
            (statusCode === 301 ||
              statusCode === 302 ||
              statusCode === 303 ||
              statusCode === 307 ||
              statusCode === 308) &&
            res.headers.location
          ) {
            res.resume();
            const next = new URL(res.headers.location, url).toString();
            return resolve(headInfo(next, redirectCount + 1));
          }

          // 200 (full) or 206 (partial) both indicate a reachable resource.
          if (statusCode !== 200 && statusCode !== 206) {
            res.resume();
            return reject(new Error(`Head request failed. HTTP ${statusCode} for ${url}`));
          }

          res.resume(); // discard the single byte
          resolve({ finalUrl: url, headers: res.headers });
        });

        req.on("error", reject);
      })
      .catch(reject);
  });
}

module.exports = { getText, getJson, headInfo, DEFAULT_HEADERS };
