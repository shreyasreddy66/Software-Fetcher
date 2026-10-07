// Same-origin HTTP contract with the Software Fetcher dashboard server (src/server.js).
// The Vite dev server proxies /api to the fetcher on 127.0.0.1:8787.
const DEFAULT_TIMEOUT_MS = 15000;

function createRequestSignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function requestJson(path, { signal, timeoutMs = DEFAULT_TIMEOUT_MS, ...options } = {}) {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');

  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }

  // nosemgrep: nodejs_scan.javascript-ssrf-rule-node_ssrf -- This is browser-side
  // code (not a server): `path` is always an internal, hardcoded same-origin API
  // route (e.g. '/api/status') passed by this module's own exported helpers, never
  // a user-supplied URL, and the request is credentials:'same-origin'. There is no
  // server-side request to forge.
  const response = await fetch(path, {
    ...options,
    headers,
    credentials: 'same-origin',
    signal: createRequestSignal(signal, timeoutMs),
  });

  if (!response.ok) {
    const contentType = response.headers.get('content-type') ?? '';
    let message;

    if (contentType.includes('application/json')) {
      const body = await response.json();
      message = body.error ?? body.message;
    } else {
      message = await response.text();
    }

    const error = new Error(message || `${response.status} ${response.statusText}`);
    error.status = response.status;
    throw error;
  }

  return response.status === 204 ? null : response.json();
}

// GET the dashboard data model: { generatedAt, destinations, counts, downloaded, detect, manual }.
export function getStatus(options) {
  return requestJson('/api/status', options);
}

// GET whether a fetch cycle is running plus the last result:
// { running, lastRun: { startedAt, finishedAt, ok, summary: { downloaded, available, upToDate, errors }, error } }.
export function getRunStatus(options) {
  return requestJson('/api/run-status', options);
}

// POST to trigger a fetch cycle. The server returns 202 when started, or 409 when one is already running.
export function triggerRun(options) {
  return requestJson('/api/run', {
    ...options,
    method: 'POST',
  });
}

// POST to trigger a Nexus retention purge. Pass { dryRun: true } to preview only.
// Returns 202 when started, or 409 when a purge is already running.
export function triggerPurge({ dryRun = false, ...options } = {}) {
  return requestJson(`/api/purge${dryRun ? '?dryRun=1' : ''}`, {
    ...options,
    method: 'POST',
  });
}

// GET whether a purge is running plus the last result:
// { purging, lastPurge: { finishedAt, ok, dryRun, noop, summary: { deleted, kept, scanned, errors }, deletedItems, error } }.
export function getPurgeStatus(options) {
  return requestJson('/api/purge-status', options);
}

// POST to trigger a SPOCC dependency audit over the Nexus-delivered software.
// Returns 202 when started, or 409 when an audit is already running.
export function triggerSpoccAudit(options) {
  return requestJson('/api/spocc/run', {
    ...options,
    method: 'POST',
  });
}

// GET whether an audit is running plus the last result:
// { auditing, lastAudit: { startedAt, finishedAt, ok, summary: { audited, approved, disapproved, simulated, note }, error } }.
export function getSpoccStatus(options) {
  return requestJson('/api/spocc-status', options);
}

// GET the list of all configured apps for the upload dropdown:
// { apps: [{ id, name, nexusApp }] }.
export function getApps(options) {
  return requestJson('/api/apps', options);
}

// POST to check whether a file already exists in Nexus. Body: { app, filename }.
// Returns { exists: boolean, url }.
export function checkNexusFile({ app, filename, ...options } = {}) {
  return requestJson('/api/nexus-check', {
    ...options,
    method: 'POST',
    body: JSON.stringify({ app, filename }),
  });
}

// POST a file to Nexus as multipart/form-data. Can't reuse requestJson because
// the body is a FormData (fetch sets the multipart boundary itself). Pass
// { overwrite: true } to PUT even when the file already exists. Returns
// { ok, url, filename } (with skipped/exists when a non-overwrite upload hit an
// existing file).
export async function uploadToNexus({ app, file, overwrite = false, signal } = {}) {
  const form = new FormData();
  form.append('app', app);
  form.append('file', file);

  const path = `/api/dropzone-upload${overwrite ? '?overwrite=1' : ''}`;
  const timeoutSignal = AbortSignal.timeout(300000);
  const response = await fetch(path, {
    method: 'POST',
    body: form,
    credentials: 'same-origin',
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const err = new Error(body.error || `${response.status} ${response.statusText}`);
    err.status = response.status;
    throw err;
  }
  return response.json();
}
