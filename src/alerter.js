"use strict";

const logger = require("./logger");

let notifier = null;
try {
  // Optional dependency: if not installed, we degrade gracefully to log-only.
  notifier = require("node-notifier");
} catch (_) {
  notifier = null;
}

/**
 * Raise an alert when new software has been fetched.
 * Always logs; additionally shows a Windows desktop notification if
 * node-notifier is available.
 */
function alertNewVersion({ name, version, previousVersion, filePath }) {
  const prev = previousVersion ? `was ${previousVersion}` : "first download";
  const message = `${name} ${version} fetched (${prev}). Saved to: ${filePath}`;

  logger.success(`ALERT: ${message}`);

  if (notifier) {
    try {
      notifier.notify({
        title: `New software fetched: ${name} ${version}`,
        message: `${prev}. Saved to download folder.`,
        sound: true,
        wait: false,
      });
    } catch (err) {
      logger.warn(`Desktop notification failed: ${err.message}`);
    }
  }
}

/**
 * Raise an alert when a NEW version of a non-downloadable ("manual") product
 * is detected. No file is fetched — this is an "update available" heads-up so
 * the user can go grab it themselves.
 */
function alertVersionAvailable({ name, version, previousVersion, note }) {
  const prev = previousVersion ? `was ${previousVersion}` : "first detection";
  const message = `${name} ${version} available (${prev}). Manual install required.`;

  logger.success(`ALERT (update available): ${message}`);

  if (notifier) {
    try {
      notifier.notify({
        title: `Update available: ${name} ${version}`,
        message: `${prev}. ${note ? note : "Download/install manually."}`,
        sound: true,
        wait: false,
      });
    } catch (err) {
      logger.warn(`Desktop notification failed: ${err.message}`);
    }
  }
}

module.exports = { alertNewVersion, alertVersionAvailable };
