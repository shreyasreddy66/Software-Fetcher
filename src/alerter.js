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

module.exports = { alertNewVersion };
