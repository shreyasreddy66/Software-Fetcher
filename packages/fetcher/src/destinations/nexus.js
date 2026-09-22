"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const { URL } = require("url");

const logger = require("../logger");

/**
 * Nexus (raw hosted repository) destination.
 *
 * Uploads the staged installer with an HTTP PUT to:
 *   {baseUrl}/repository/{repo}/{prefix}/{app}/{version}/{file}
 *
 * The default layout gives you, e.g.:
 *   https://nexus.example.com/repository/software-installers/software/notepad++/8.9.8/npp.8.9.8.Installer.x64.exe
 *
 * Credentials and base URL come from ENVIRONMENT VARIABLES so no secrets or
 * internal hostnames live in the config file:
 *   NEXUS_URL        e.g. https://nexus.example.com   (or set dest.baseUrl)
 *   NEXUS_USERNAME
 *   NEXUS_PASSWORD   (password or token)
 *
 * dest config:
 *   { "type": "nexus",
 *     "repo": "software-installers",
 *     "prefix": "software",                         // optional, default "software"
 *     "layout": "${prefix}/${app}/${version}/${file}" }  // optional
 */

function resolveBaseUrl(dest) {
  const base = (process.env.NEXUS_URL || dest.baseUrl || "").trim();
  return base.replace(/\/+$/, ""); // strip trailing slashes
}

function buildObjectPath(dest, artifact) {
  const layout = dest.layout || "${prefix}/${app}/${file}";
  // Prefer an explicit Nexus folder name (nexusApp) over the tracking id.
  const appFolder = artifact.nexusApp || artifact.app;
  const vars = {
    prefix: (dest.prefix || "software").replace(/^\/+|\/+$/g, ""),
    app: encodeURIComponent(appFolder),
    version: encodeURIComponent(artifact.version),
    file: encodeURIComponent(artifact.assetName),
  };
  return layout.replace(/\$\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}

function putFile(targetUrl, filePath, auth) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const client = u.protocol === "http:" ? http : https;
    const stat = fs.statSync(filePath);

    const headers = {
      "Content-Type": "application/octet-stream",
      "Content-Length": stat.size,
    };
    if (auth) {
      headers.Authorization =
        "Basic " + Buffer.from(auth).toString("base64");
    }

    const req = client.request(
      targetUrl,
      { method: "PUT", headers },
      (res) => {
        const { statusCode } = res;
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          // Nexus returns 201 Created (or 200/204 depending on version/overwrite).
          if (statusCode >= 200 && statusCode < 300) {
            resolve({ statusCode });
          } else {
            reject(
              new Error(
                `Nexus upload failed. HTTP ${statusCode} for ${targetUrl}` +
                  (body ? ` — ${body.slice(0, 300)}` : "")
              )
            );
          }
        });
      }
    );

    req.on("error", reject);
    fs.createReadStream(filePath).pipe(req);
  });
}

/**
 * @param {object} dest      destination config
 * @param {object} artifact  { app, version, assetName, stagedPath }
 * @returns {Promise<{ok:boolean, location:string, link:string|null}>}
 */
async function deliver(dest, artifact) {
  const baseUrl = resolveBaseUrl(dest);
  if (!baseUrl) {
    throw new Error(
      "Nexus destination: no base URL. Set NEXUS_URL env var or dest.baseUrl."
    );
  }
  if (!dest.repo) {
    throw new Error('Nexus destination: "repo" is required in the config.');
  }

  const objectPath = buildObjectPath(dest, artifact);
  const targetUrl = `${baseUrl}/repository/${dest.repo}/${objectPath}`;

  const username = process.env.NEXUS_USERNAME || "";
  const password = process.env.NEXUS_PASSWORD || "";
  const auth = username ? `${username}:${password}` : null;
  if (!auth) {
    logger.warn(
      "Nexus destination: NEXUS_USERNAME/NEXUS_PASSWORD not set — attempting anonymous upload (will fail if the repo requires auth)."
    );
  }

  await putFile(targetUrl, artifact.stagedPath, auth);

  return { ok: true, location: targetUrl, link: targetUrl };
}

module.exports = { deliver, buildObjectPath, resolveBaseUrl };
