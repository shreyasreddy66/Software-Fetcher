import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkNexusFile, getApps, uploadToNexus } from './api/client.js';

// Mirrors the server's ALLOWED_UPLOAD_EXT. The server is the real gate; this is
// a client-side convenience filter + the <input accept> list.
const ACCEPT_ATTR = '.exe,.msi,.msp,.dmg,.pkg,.tar,.tar.gz,.tgz,.zip';
const ALLOWED_EXT = ['.exe', '.msi', '.msp', '.dmg', '.pkg', '.tar.gz', '.tgz', '.tar', '.zip'];

function hasAllowedExt(name) {
  const lower = name.toLowerCase();
  return ALLOWED_EXT.some((ext) => lower.endsWith(ext));
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
}

// Same linear pattern the server uses to pre-fill a version from a filename:
// each ".digits" group is delimited by a literal dot, so there is no ambiguity.
function versionFromFilename(name) {
  const m = /(\d+(?:\.\d+)+)/.exec(name);
  return m ? m[1] : '';
}

// Mirrors the server's version allowlist (the server is the real gate).
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
function isValidVersion(version) {
  return VERSION_PATTERN.test(version) && !version.includes('..');
}

let fileIdCounter = 0;
function nextId() {
  fileIdCounter += 1;
  return `f${Date.now().toString(36)}-${fileIdCounter}`;
}

// A Calcite <calcite-select> doesn't emit a React synthetic event; subscribe to
// its calciteSelectChange event via a ref so React state stays in sync.
function AppSelect({ apps, value, disabled, onChange }) {
  const ref = useRef(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const handler = () => onChange(el.value);
    el.addEventListener('calciteSelectChange', handler);
    return () => el.removeEventListener('calciteSelectChange', handler);
  }, [onChange]);

  // Keep the custom element's value attribute in sync with React state.
  useEffect(() => {
    if (ref.current && value != null) ref.current.value = value;
  }, [value]);

  return (
    <calcite-select
      ref={ref}
      label="Destination app folder"
      scale="s"
      disabled={disabled || undefined}
    >
      <calcite-option value="" selected={!value || undefined}>
        Select app…
      </calcite-option>
      {apps.map((app) => (
        <calcite-option key={app.id} value={app.id} selected={value === app.id || undefined}>
          {app.name}
        </calcite-option>
      ))}
    </calcite-select>
  );
}

// Map a status + optional error to the chip's icon/tone/text. Works for both an
// item-level status and a single per-environment status, so one chip and
// per-environment chips share the exact same visual language.
function statusVisual(item) {
  switch (item.status) {
    case 'uploading':
      return { icon: null, tone: 'brand', text: 'Uploading…' };
    case 'uploaded':
      return { icon: 'check-circle', tone: 'success', text: 'Uploaded' };
    case 'exists':
      return { icon: 'information', tone: 'info', text: 'Already in Nexus' };
    case 'failed':
      return { icon: 'exclamation-mark-triangle', tone: 'danger', text: item.error || 'Failed' };
    default:
      return { icon: 'pause', tone: 'neutral', text: 'Pending' };
  }
}

// Collapse the per-environment outcomes into a single item-level status so the
// existing busy/disabled/pending logic keeps working: worst case wins
// (failed > uploading > pending > exists > uploaded).
const STATUS_RANK = { failed: 5, uploading: 4, pending: 3, exists: 2, uploaded: 1 };
function worstStatus(environments) {
  if (!environments || environments.length === 0) return 'pending';
  let worst = environments[0].status || 'pending';
  for (const env of environments) {
    const s = env.status || 'pending';
    if ((STATUS_RANK[s] || 0) > (STATUS_RANK[worst] || 0)) worst = s;
  }
  return worst;
}

export default function UploadPage({ model }) {
  const nexusAvailable = !!model?.nexusRetention?.available;

  const [apps, setApps] = useState([]);
  const [appsError, setAppsError] = useState(null);
  // { id, file, app, version, subfolder, status, url, error, environments: [{ label, status, url, error }] }
  // `status`/`url`/`error` are item-level (derived from the worst per-env outcome)
  // so the existing busy/disabled/pending logic keeps working; `environments`
  // carries the independent per-destination outcomes for the status chips.
  const [items, setItems] = useState([]);
  const [overwrite, setOverwrite] = useState(false);
  const [batch, setBatch] = useState(null); // { current, total } during Upload All
  const [dragActive, setDragActive] = useState(false);
  const [summary, setSummary] = useState(null);

  const inputRef = useRef(null);
  const dragDepth = useRef(0);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    let cancelled = false;
    getApps()
      .then((data) => {
        if (!cancelled) setApps(data.apps || []);
      })
      .catch((err) => {
        if (!cancelled) setAppsError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const addFiles = useCallback((fileList) => {
    const incoming = Array.from(fileList || []);
    if (incoming.length === 0) return;
    const accepted = [];
    const rejected = [];
    for (const file of incoming) {
      if (hasAllowedExt(file.name)) accepted.push(file);
      else rejected.push(file.name);
    }
    if (accepted.length) {
      setItems((current) => [
        ...current,
        ...accepted.map((file) => ({
          id: nextId(),
          file,
          app: '',
          version: versionFromFilename(file.name),
          subfolder: '',
          status: 'pending',
          url: null,
          error: null,
          environments: [],
        })),
      ]);
    }
    if (rejected.length) {
      setSummary({
        tone: 'danger',
        message: `Rejected ${rejected.length} unsupported file${rejected.length === 1 ? '' : 's'}: ${rejected.join(', ')}. Allowed: ${ACCEPT_ATTR}`,
      });
    }
  }, []);

  const onDrop = useCallback(
    (event) => {
      event.preventDefault();
      dragDepth.current = 0;
      setDragActive(false);
      if (!nexusAvailable) return;
      addFiles(event.dataTransfer?.files);
    },
    [addFiles, nexusAvailable],
  );

  const onDragOver = useCallback((event) => {
    event.preventDefault();
  }, []);

  const onDragEnter = useCallback(
    (event) => {
      event.preventDefault();
      if (!nexusAvailable) return;
      dragDepth.current += 1;
      setDragActive(true);
    },
    [nexusAvailable],
  );

  const onDragLeave = useCallback((event) => {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }, []);

  const openPicker = useCallback(() => {
    if (nexusAvailable) inputRef.current?.click();
  }, [nexusAvailable]);

  const onInputChange = useCallback(
    (event) => {
      addFiles(event.target.files);
      event.target.value = ''; // allow re-selecting the same file
    },
    [addFiles],
  );

  const setItemApp = useCallback((id, app) => {
    setItems((current) => current.map((it) => (it.id === id ? { ...it, app, subfolder: '' } : it)));
  }, []);

  const setItemVersion = useCallback((id, version) => {
    setItems((current) => current.map((it) => (it.id === id ? { ...it, version } : it)));
  }, []);

  const setItemSubfolder = useCallback((id, subfolder) => {
    setItems((current) => current.map((it) => (it.id === id ? { ...it, subfolder } : it)));
  }, []);

  const appFor = useCallback((item) => apps.find((a) => a.id === item.app), [apps]);

  // The first thing still missing before an item can upload, or null when it is
  // ready: an app, a valid version, and a subfolder when the app defines any.
  const missingReason = useCallback(
    (item) => {
      if (!item.app) return 'Choose an app first.';
      const version = item.version.trim();
      if (!version) return 'Enter a version.';
      if (!isValidVersion(version)) {
        return 'Version can only use letters, digits and . _ + - (max 64, no "..").';
      }
      const needsSub = (appFor(item)?.uploadSubfolders?.length ?? 0) > 0;
      if (needsSub && !item.subfolder) return 'Choose a subfolder.';
      return null;
    },
    [appFor],
  );

  const isReady = useCallback((item) => missingReason(item) === null, [missingReason]);

  const removeItem = useCallback((id) => {
    setItems((current) => current.filter((it) => it.id !== id));
  }, []);

  const clearAll = useCallback(() => {
    setItems([]);
    setSummary(null);
  }, []);

  const patchItem = useCallback((id, patch) => {
    setItems((current) => current.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  }, []);

  // Write the per-environment outcomes onto an item and derive its item-level
  // status/url/error from the worst per-env outcome. The item-level url/error
  // come from the environment that defines the derived status so a single-env
  // row behaves exactly as before.
  const setItemEnvironments = useCallback(
    (id, environments) => {
      const status = worstStatus(environments);
      const driver = environments.find((env) => (env.status || 'pending') === status) || environments[0] || {};
      patchItem(id, {
        environments,
        status,
        url: driver.url ?? null,
        error: driver.error ?? null,
      });
    },
    [patchItem],
  );

  // Map a check/upload response into a per-environment array. Falls back to the
  // legacy single-result shape so an older backend still renders one chip.
  const toCheckEnvironments = useCallback((check) => {
    if (Array.isArray(check?.environments)) {
      return check.environments
        .filter((env) => env.available !== false && env.exists)
        .map((env) => ({ label: env.label, status: 'exists', url: env.url ?? null, error: null }));
    }
    return check?.exists ? [{ label: null, status: 'exists', url: check.url ?? null, error: null }] : [];
  }, []);

  const toUploadEnvironments = useCallback((result) => {
    if (Array.isArray(result?.environments)) {
      return result.environments.map((env) => ({
        label: env.label,
        status: env.status || (env.error ? 'failed' : 'uploaded'),
        url: env.url ?? null,
        error: env.error ?? null,
      }));
    }
    // Legacy single-result shape.
    if (result?.skipped && result?.exists) {
      return [{ label: null, status: 'exists', url: result.url ?? null, error: null }];
    }
    return [{ label: null, status: 'uploaded', url: result?.url ?? null, error: null }];
  }, []);

  // Upload a single staged item. Returns a result tag used for the batch
  // summary: 'uploaded' | 'exists' | 'failed' (worst-case across environments).
  const uploadOne = useCallback(
    async (item) => {
      if (!isReady(item)) {
        patchItem(item.id, {
          status: 'failed',
          error: 'Pick an app, a version and (if required) a subfolder first.',
          environments: [],
        });
        return 'failed';
      }
      patchItem(item.id, { status: 'uploading', error: null });
      try {
        if (!overwrite) {
          const check = await checkNexusFile({
            app: item.app,
            filename: item.file.name,
            version: item.version.trim(),
            subfolder: item.subfolder || undefined,
          });
          const existing = toCheckEnvironments(check);
          // When every available environment already has the file, nothing to
          // upload — report per-env 'exists' and stop (matches today for 1 env).
          const hasEnvArray = Array.isArray(check?.environments);
          const availableCount = hasEnvArray
            ? check.environments.filter((env) => env.available !== false).length
            : 1;
          if (existing.length > 0 && existing.length === availableCount) {
            setItemEnvironments(item.id, existing);
            return worstStatus(existing);
          }
        }
        const result = await uploadToNexus({
          app: item.app,
          version: item.version.trim(),
          subfolder: item.subfolder || undefined,
          file: item.file,
          overwrite,
        });
        const environments = toUploadEnvironments(result);
        setItemEnvironments(item.id, environments);
        return worstStatus(environments);
      } catch (err) {
        patchItem(item.id, { status: 'failed', error: err.message, environments: [] });
        return 'failed';
      }
    },
    [isReady, overwrite, patchItem, setItemEnvironments, toCheckEnvironments, toUploadEnvironments],
  );

  const uploadAll = useCallback(async () => {
    const queue = itemsRef.current
      .filter((it) => (it.status === 'pending' || it.status === 'failed') && isReady(it))
      .map((it) => it.id);
    if (queue.length === 0) return;
    setSummary(null);
    const totals = { uploaded: 0, exists: 0, failed: 0 };
    for (let i = 0; i < queue.length; i += 1) {
      setBatch({ current: i + 1, total: queue.length });
      // Re-read the item from the latest state so the current app selection is used.
      const latest = itemsRef.current.find((it) => it.id === queue[i]);
      if (!latest) continue;
      const tag = await uploadOne(latest);
      if (tag in totals) totals[tag] += 1;
    }
    setBatch(null);
    setSummary({
      tone: totals.failed ? 'warning' : 'success',
      message: `${totals.uploaded} uploaded, ${totals.failed} failed, ${totals.exists} already existed.`,
    });
  }, [isReady, uploadOne]);

  const pendingCount = useMemo(
    () =>
      items.filter((it) => (it.status === 'pending' || it.status === 'failed') && isReady(it)).length,
    [items, isReady],
  );
  const busy = batch != null;

  return (
    <section className="surface">
      <div className="section-heading">
        <div>
          <span className="eyebrow">Manual delivery</span>
          <h2>Upload to Nexus</h2>
        </div>
      </div>

      {!nexusAvailable && (
        <calcite-notice open icon="exclamation-mark-triangle" kind="warning" scale="m">
          <div slot="title">Nexus is not configured</div>
          <div slot="message">
            Enable the nexus destination in <span className="mono">config/software.json</span> and set
            the <span className="mono">NEXUS_URL</span>, <span className="mono">NEXUS_USERNAME</span>,
            and <span className="mono">NEXUS_PASSWORD</span> environment variables to upload.
          </div>
        </calcite-notice>
      )}

      {appsError && (
        <calcite-notice open icon="exclamation-mark-triangle" kind="danger" scale="m">
          <div slot="message">Could not load the app list: {appsError}</div>
        </calcite-notice>
      )}

      <p className="quiet-note" style={{ marginTop: '12px' }}>
        Drop installers you obtained by hand (licensed or blocked products) to file them in Nexus
        under <span className="mono">software/&lt;app&gt;/&lt;version&gt;/[&lt;subfolder&gt;/]&lt;file&gt;</span>,
        the same version-folder structure the automated fetcher uses. Accepted: {ACCEPT_ATTR}.
      </p>

      <div
        className={`dropzone${dragActive ? ' dropzone--active' : ''}${nexusAvailable ? '' : ' dropzone--disabled'}`}
        role="button"
        tabIndex={nexusAvailable ? 0 : -1}
        aria-disabled={!nexusAvailable}
        onClick={openPicker}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && nexusAvailable) {
            e.preventDefault();
            openPicker();
          }
        }}
        onDrop={onDrop}
        onDragOver={onDragOver}
        onDragEnter={onDragEnter}
        onDragLeave={onDragLeave}
      >
        <calcite-icon icon="upload-to" scale="l" />
        <p className="dropzone__title">Drag files here or click to browse</p>
        <p className="dropzone__hint">{ACCEPT_ATTR}</p>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT_ATTR}
          style={{ display: 'none' }}
          onChange={onInputChange}
          disabled={!nexusAvailable}
        />
      </div>

      {summary && (
        <calcite-notice
          open
          icon={summary.tone === 'success' ? 'check-circle' : 'exclamation-mark-triangle'}
          kind={summary.tone}
          scale="s"
          style={{ marginTop: '14px' }}
        >
          <div slot="message">{summary.message}</div>
        </calcite-notice>
      )}

      {items.length > 0 && (
        <>
          <div className="upload-bulkbar">
            <div className="upload-bulkbar__actions">
              <calcite-button
                appearance="solid"
                icon-start="upload-to"
                scale="s"
                loading={busy || undefined}
                disabled={busy || pendingCount === 0 || !nexusAvailable || undefined}
                onClick={uploadAll}
              >
                {busy ? `Uploading ${batch.current}/${batch.total}…` : `Upload all (${pendingCount})`}
              </calcite-button>
              <calcite-button
                appearance="outline"
                icon-start="trash"
                scale="s"
                disabled={busy || undefined}
                onClick={clearAll}
              >
                Clear all
              </calcite-button>
            </div>
            <label className="upload-overwrite">
              <calcite-switch
                ref={(el) => {
                  if (!el) return;
                  el.checked = overwrite;
                }}
                scale="s"
                onCalciteSwitchChange={(e) => setOverwrite(e.target.checked)}
              />
              <span>Overwrite existing</span>
            </label>
          </div>

          <div className="upload-list">
            {items.map((item) => {
              const visual = statusVisual(item);
              const locked = item.status === 'uploading' || busy;
              const done = item.status === 'uploaded' || item.status === 'exists';
              const appEntry = appFor(item);
              const subfolders = appEntry?.uploadSubfolders || [];
              const fieldsDisabled = locked || done || !nexusAvailable;
              const versionText = item.version.trim();
              const fileVersion = versionFromFilename(item.file.name);
              return (
                <div className="upload-row" key={item.id}>
                  <div className="upload-row__file">
                    <calcite-icon icon="file" scale="s" />
                    <div>
                      <div className="upload-row__name">{item.file.name}</div>
                      <div className="upload-row__size">{formatBytes(item.file.size)}</div>
                    </div>
                  </div>

                  <div className="upload-row__app">
                    <AppSelect
                      apps={apps}
                      value={item.app}
                      disabled={locked || done || !nexusAvailable}
                      onChange={(app) => setItemApp(item.id, app)}
                    />
                    <input
                      type="text"
                      className="upload-row__version"
                      aria-label="Version"
                      placeholder="Version (required)"
                      maxLength={64}
                      value={item.version}
                      disabled={fieldsDisabled}
                      onChange={(e) => setItemVersion(item.id, e.target.value)}
                    />
                    {subfolders.length > 0 && (
                      <select
                        aria-label="Subfolder"
                        value={item.subfolder}
                        disabled={fieldsDisabled}
                        onChange={(e) => setItemSubfolder(item.id, e.target.value)}
                      >
                        <option value="">Select subfolder…</option>
                        {subfolders.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  {item.environments && item.environments.length > 1 ? (
                    // Multiple nexus environments: one chip per environment,
                    // reusing the exact same statusVisual()/tone classes and the
                    // <a href> link pattern, each labeled with its env label.
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
                      {item.environments.map((env, i) => {
                        const envVisual = statusVisual(env);
                        const envDone = env.status === 'uploaded' || env.status === 'exists';
                        const envLabel = env.label || `env ${i + 1}`;
                        const text = `${envLabel}: ${envVisual.text}`;
                        return (
                          <div
                            key={env.label || i}
                            className={`upload-row__status upload-row__status--${envVisual.tone}`}
                          >
                            {envVisual.icon && <calcite-icon icon={envVisual.icon} scale="s" />}
                            {env.url && envDone ? (
                              <a href={env.url} target="_blank" rel="noreferrer" title={text}>
                                {text}
                              </a>
                            ) : (
                              <span title={env.error || text}>{text}</span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    // Zero or one environment: render exactly as today — a single
                    // chip driven by the item-level status (uploading/pending or
                    // the lone environment's outcome).
                    <div className={`upload-row__status upload-row__status--${visual.tone}`}>
                      {item.status === 'uploading' ? (
                        <calcite-loader inline label="Uploading" />
                      ) : (
                        visual.icon && <calcite-icon icon={visual.icon} scale="s" />
                      )}
                      {item.url && done ? (
                        <a href={item.url} target="_blank" rel="noreferrer">
                          {visual.text}
                        </a>
                      ) : (
                        <span title={item.error || visual.text}>{visual.text}</span>
                      )}
                    </div>
                  )}

                  <div className="upload-row__actions">
                    {/* The tooltip sits on a wrapper: a disabled button may not
                        receive hover events. It only explains the "not ready"
                        case, so it is empty once the item is ready or done. */}
                    <span title={!done && !locked ? missingReason(item) || undefined : undefined}>
                      <calcite-button
                        appearance="outline"
                        icon-start="upload-to"
                        scale="s"
                        loading={item.status === 'uploading' || undefined}
                        disabled={locked || done || !isReady(item) || !nexusAvailable || undefined}
                        onClick={() => uploadOne(item)}
                      >
                        Upload
                      </calcite-button>
                    </span>
                    <calcite-button
                      appearance="transparent"
                      icon-start="x"
                      scale="s"
                      kind="neutral"
                      disabled={item.status === 'uploading' || undefined}
                      onClick={() => removeItem(item.id)}
                      title="Remove from staging"
                      aria-label="Remove from staging"
                    />
                  </div>

                  {/* Non-blocking hint: the typed version differs from the one in
                      the filename (catches typos). The upload is still allowed. */}
                  {versionText && fileVersion && versionText !== fileVersion && (
                    <div className="upload-row__hint upload-row__hint--warn" role="status">
                      Heads up: the filename suggests version{' '}
                      <span className="mono">{fileVersion}</span>, but you entered{' '}
                      <span className="mono">{versionText}</span>.
                    </div>
                  )}

                  {appEntry && versionText && (
                    <div className="upload-row__hint mono">
                      Target: software/{appEntry.nexusApp}/{versionText}/{item.subfolder ? `${item.subfolder}/` : ''}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
