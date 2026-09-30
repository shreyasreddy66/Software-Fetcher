"use strict";

const fs = require("fs");
const path = require("path");

const LOG_DIR = path.join(__dirname, "..", "logs");
const LOG_FILE = path.join(LOG_DIR, "fetcher.log");

function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) {  // nosemgrep: eslint.detect-non-literal-fs-filename
    fs.mkdirSync(LOG_DIR, { recursive: true });  // nosemgrep: eslint.detect-non-literal-fs-filename
  }
}

function timestamp() {
  return new Date().toISOString();
}

function write(level, message) {
  const line = `[${timestamp()}] [${level}] ${message}`;
  // Console output
  if (level === "ERROR") {
    console.error(line);
  } else {
    console.log(line);
  }
  // File output
  try {
    ensureLogDir();
    fs.appendFileSync(LOG_FILE, line + "\n", "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
  } catch (err) {
    console.error(`[${timestamp()}] [ERROR] Failed to write log file: ${err.message}`);
  }
}

module.exports = {
  info: (msg) => write("INFO", msg),
  warn: (msg) => write("WARN", msg),
  error: (msg) => write("ERROR", msg),
  success: (msg) => write("OK", msg),
  logFile: LOG_FILE,
};
