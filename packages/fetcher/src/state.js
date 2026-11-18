"use strict";

const fs = require("fs");
const path = require("path");

const STATE_DIR = path.join(__dirname, "..", "state");
const STATE_FILE = path.join(STATE_DIR, "versions.json");

function ensureStateDir() {
  if (!fs.existsSync(STATE_DIR)) {  // nosemgrep: eslint.detect-non-literal-fs-filename
    fs.mkdirSync(STATE_DIR, { recursive: true });  // nosemgrep: eslint.detect-non-literal-fs-filename
  }
}

/**
 * Load the persisted state. Shape:
 * {
 *   "<softwareId>": {
 *     "fetchedVersion": "8.6.9",
 *     "fetchedAt": "2026-09-14T09:00:00.000Z",
 *     "assetName": "npp.8.6.9.Installer.x64.exe",
 *     "filePath": "C:\\...\\Kubernetes\\npp.8.6.9.Installer.x64.exe",
 *     "lastCheckedAt": "2026-09-14T09:00:00.000Z",
 *     "latestVersion": "8.6.9"
 *   }
 * }
 */
function load() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};  // nosemgrep: eslint.detect-non-literal-fs-filename
    const raw = fs.readFileSync(STATE_FILE, "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
    return raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    // Corrupt state should not crash the app; start fresh but warn via return.
    return {};
  }
}

function save(state) {
  ensureStateDir();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");  // nosemgrep: eslint.detect-non-literal-fs-filename
}

function get(state, id) {
  return state[id] || null;
}

function update(state, id, patch) {
  state[id] = Object.assign({}, state[id], patch);
  return state[id];
}

/**
 * Remove state keys that no longer match any configured software id (e.g. an
 * entry that was renamed or removed). Mutates `state` and returns the removed
 * keys; the caller decides whether to save.
 *
 * Safety: does nothing (returns []) unless `validIds` is a non-empty array of
 * ids, so an empty or failed-to-load config can never wipe the state.
 */
function prune(state, validIds) {
  if (!state || typeof state !== "object") return [];
  if (!Array.isArray(validIds) || validIds.length === 0) return [];
  const keep = new Set(validIds);
  const removed = [];
  for (const key of Object.keys(state)) {
    if (!keep.has(key)) {
      delete state[key];
      removed.push(key);
    }
  }
  return removed;
}

module.exports = { load, save, get, update, prune, stateFile: STATE_FILE };
