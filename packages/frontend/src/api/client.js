// Same-origin HTTP contract with the Software Fetcher dashboard server (src/server.js).
// The Vite dev server proxies /api to the fetcher on 127.0.0.1:8787.
const DEFAULT_TIMEOUT_MS = 15000;

function createRequestSignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

// Closed allowlist of the exact backend request targets this client may call,
// including the two query-string variants the dashboard actually sends. The
// dashboard talks to a fixed, known set of same-origin /api/* routes, so we
// enumerate every one of them rather than accept a free-form value. This removes
// the SSRF surface (CWE-918): a request is only ever issued when the requested
// path is a member of this allowlist, so fetch() can never target an
// absolute/external or protocol-relative URL or traverse out of /api/.
const ALLOWED_API_PATHS = [
  '/api/status',
  '/api/run',
  '/api/run-status',
  '/api/purge',
  '/api/purge?dryRun=1',
  '/api/purge-status',
  '/api/spocc/run',
  '/api/spocc-status',
  '/api/apps',
  '/api/nexus-check',
  '/api/dropzone-upload',
  '/api/dropzone-upload?overwrite=1',
];

async function requestJson(path, { signal, timeoutMs = DEFAULT_TIMEOUT_MS, ...options } = {}) {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');

  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }

  // SSRF guard (CWE-918): only issue the request when `path` is a member of the
  // same-origin /api/* allowlist. The request is made exclusively inside the
  // allowlist-membership branch, so a free-form value never reaches fetch() and
  // can never target an off-origin host.
  if (ALLOWED_API_PATHS.includes(path)) {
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

  throw new Error(`Blocked API path outside the allowlist: ${path}`);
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
// { apps: [{ id, name, nexusApp, uploadSubfolders }] } (uploadSubfolders is [] when the app has none).
export function getApps(options) {
  return requestJson('/api/apps', options);
}

// POST to check whether a file already exists in Nexus. Body: { app, filename, version, subfolder }.
// Returns the per-environment shape (one entry per enabled nexus destination):
//   { environments: [{ label, url, exists, available, reason }] }
//   - available:true entries carry url + exists; reason is null unless the HEAD
//     itself failed (then exists:false, available:true, reason:'check failed: …').
//   - available:false entries have url:null, exists:false and a reason string.
// The legacy single-result shape { exists, url } may still be tolerated by
// callers for safety, but the server now returns `environments`.
export function checkNexusFile({ app, filename, version, subfolder, ...options } = {}) {
  return requestJson('/api/nexus-check', {
    ...options,
    method: 'POST',
    body: JSON.stringify({ app, filename, version, subfolder }),
  });
}

// POST a file to Nexus as multipart/form-data. Can't reuse requestJson because
// the body is a FormData (fetch sets the multipart boundary itself). Pass
// { overwrite: true } to PUT even when the file already exists. Returns the
// per-environment shape (one entry per enabled nexus destination):
//   { ok, filename, environments: [{ label, url, status: 'uploaded'|'exists'|'failed', error? }] }
//   - ok === true when >=1 env is 'uploaded' or 'exists'; a single-env failure
//     no longer aborts the others, and all-failed => ok:false.
// The legacy single-result shapes ({ ok, url, filename } and
// { ok, skipped, exists, url, filename }) may still be tolerated by callers for
// safety, but the server now returns `environments`.
// Text fields (app, version, subfolder) are appended before the file part.
export async function uploadToNexus({ app, version, subfolder, file, overwrite = false, signal } = {}) {
  const form = new FormData();
  form.append('app', app);
  form.append('version', version);
  if (subfolder) form.append('subfolder', subfolder);
  form.append('file', file);

  const path = `/api/dropzone-upload${overwrite ? '?overwrite=1' : ''}`;
  const timeoutSignal = AbortSignal.timeout(300000);
  // SSRF guard (CWE-918): same same-origin /api/* allowlist check as
  // requestJson() above — the request is made exclusively inside the
  // allowlist-membership branch, so only an allowlisted path reaches fetch().
  if (ALLOWED_API_PATHS.includes(path)) {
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

  throw new Error(`Blocked API path outside the allowlist: ${path}`);
}
