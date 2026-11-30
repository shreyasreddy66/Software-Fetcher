import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { navigationItems, pageDetails } from './navigation.js';
import UploadPage from './UploadPage.jsx';
import {
  getPurgeStatus,
  getRunStatus,
  getSpoccStatus,
  getStatus,
  triggerPurge,
  triggerRun,
  triggerSpoccAudit,
} from './api/client.js';

const THEME_STORAGE_KEY = 'software-fetcher-theme';
const RUN_POLL_INTERVAL_MS = 1500;

function resolveInitialTheme() {
  if (typeof window === 'undefined') return 'light';
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  if (stored === 'light' || stored === 'dark') return stored;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function formatTime(value) {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function formatRelativeTime(value) {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);

  const elapsedSeconds = (Date.now() - date.getTime()) / 1000;
  const units = [
    ['year', 365 * 24 * 60 * 60],
    ['month', 30 * 24 * 60 * 60],
    ['week', 7 * 24 * 60 * 60],
    ['day', 24 * 60 * 60],
    ['hour', 60 * 60],
    ['minute', 60],
    ['second', 1],
  ];
  const [unit, secondsPerUnit] =
    units.find(([, seconds]) => Math.abs(elapsedSeconds) >= seconds) ?? units.at(-1);

  return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(
    -Math.round(elapsedSeconds / secondsPerUnit),
    unit,
  );
}

function initials(text) {
  return (text ?? 'Software Fetcher')
    .split(/\s+/)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

function StatusBadge({ state, label, title }) {
  return (
    <span className={`status status--${state}`} title={title ?? label} aria-label={title ?? label}>
      <span className="status__dot" />
      {label}
    </span>
  );
}

function EmptyState({ icon, title, description }) {
  return (
    <div className="empty-state">
      <calcite-icon icon={icon} scale="l" />
      <strong>{title}</strong>
      <span>{description}</span>
    </div>
  );
}

function Stat({ label, value, tone, detail }) {
  return (
    <div className={`metric metric--${tone ?? 'neutral'}`}>
      <span className="metric__label">{label}</span>
      <strong className="metric__value">{value}</strong>
      <span className="metric__detail">{detail}</span>
    </div>
  );
}

function RepoIcon({ icon }) {
  return (
    <span className="repo-icon">
      <calcite-icon icon={icon} scale="s" />
    </span>
  );
}

function DateCell({ value }) {
  if (!value) return <span className="quiet-note">never</span>;
  return (
    <span className="date-value" title={formatTime(value)}>
      {formatRelativeTime(value)}
    </span>
  );
}

function LinkCell({ url, label = 'Download', icon = 'download' }) {
  if (!url) return <span className="quiet-note">—</span>;
  return (
    <a className="link-cell" href={url} target="_blank" rel="noopener noreferrer">
      <calcite-icon icon={icon} scale="s" />
      {label}
    </a>
  );
}

// Per-kind presentation metadata for the unified Software list. The icons and
// tones reuse the existing three-page design language (download-to / search /
// lock) so the detection tag reads the same as the old separate pages.
const KIND_META = {
  auto: { label: 'Auto', icon: 'download-to' },
  detect: { label: 'Detect', icon: 'search' },
  manual: { label: 'Manual', icon: 'lock' },
};

// A row counts as "new this week" when its unified last-updated time is within
// the last 7 days. Drives the green "new" badge in the Software list.
const NEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function isNewThisWeek(lastUpdated) {
  if (!lastUpdated) return false;
  const t = new Date(lastUpdated).getTime();
  if (Number.isNaN(t)) return false;
  return Date.now() - t <= NEW_WINDOW_MS;
}

// Merge the backend's three arrays (downloaded / detect / manual) into one
// unified row list. The original per-kind objects are spread onto each row so
// detect/Esri fields (patchesByProduct, latestPatch, versionSource, …) and
// manual fields (note, detectable) survive untouched for rendering. Derivation
// only — no backend change; every field below already exists on the model.
function buildUnifiedRows(model) {
  if (!model) return [];
  const auto = (model.downloaded ?? []).map((item) => ({
    ...item,
    kind: 'auto',
    version: item.fetchedVersion ?? item.latestVersion ?? null,
    // Last downloaded/fetched, falling back to last-checked only when absent.
    lastUpdated: item.fetchedAt ?? item.lastCheckedAt ?? null,
    status: item.updateAvailable ? 'update available' : 'up to date',
  }));
  const detect = (model.detect ?? []).map((item) => ({
    ...item,
    kind: 'detect',
    version: item.detectedVersion ?? null,
    lastUpdated: item.detectedAt ?? item.lastCheckedAt ?? null,
    status: 'detected',
    updateAvailable: false,
  }));
  const manual = (model.manual ?? []).map((item) => ({
    ...item,
    kind: 'manual',
    source: item.source ?? 'manual',
    version: item.detectedVersion ?? null,
    lastUpdated: item.detectedAt ?? item.lastCheckedAt ?? null,
    status: 'manual',
    updateAvailable: false,
  }));
  return [...auto, ...detect, ...manual];
}

// Short derived status → StatusBadge visual state. Only "update available"
// (amber) and "up to date" (green) carry a tone; detect/manual are neutral.
function statusBadgeState(status) {
  if (status === 'update available') return 'update';
  if (status === 'up to date') return 'current';
  return 'neutral';
}

// Render the per-kind Action/Link cell for a unified row, preserving every
// link/datum the three old pages showed (Nexus link OR folder path for auto;
// Info + direct .msp patch links for detect; "Get it" for manual).
function ActionCell({ row }) {
  if (row.kind === 'auto') {
    if (row.locationType === 'nexus' && row.locationLink) {
      return <LinkCell url={row.locationLink} label="Nexus" icon="launch" />;
    }
    if (row.location) {
      return (
        <span className="cell-detail" title={row.location}>
          {row.location}
        </span>
      );
    }
    return <span className="quiet-note">—</span>;
  }
  if (row.kind === 'manual') {
    return <LinkCell url={row.link} label="Get it" icon="launch" />;
  }
  // detect
  if (row.latestPatch) {
    return (
      <div className="cell-detail link-group">
        <LinkCell url={row.link} label="Info" icon="launch" />
        {row.latestPatch.fileUrl && (
          <LinkCell url={row.latestPatch.fileUrl} label="Patch" icon="download" />
        )}
      </div>
    );
  }
  if (row.versionSource === 'patch-fallback' && row.patchFallback) {
    return (
      <div className="cell-detail link-group">
        <LinkCell url={row.link} label="Info" icon="launch" />
        {row.patchFallback.fileUrl && (
          <LinkCell url={row.patchFallback.fileUrl} label="Patch" icon="download" />
        )}
      </div>
    );
  }
  return <LinkCell url={row.link} />;
}

// Render the Version cell content per kind. Preserves the detect/Esri version
// branching (latestPatch / patch-fallback / plain) and the manual "why manual"
// note, plus the auto update-available chip, so nothing shown today is lost.
function VersionCell({ row }) {
  if (row.kind === 'auto') {
    return (
      <>
        <span className="mono">{row.version ?? '—'}</span>
        {row.updateAvailable && (
          <div className="cell-detail">
            <StatusBadge
              state="update"
              label={`update: ${row.latestVersion}`}
              title={`A newer version (${row.latestVersion}) is available`}
            />
          </div>
        )}
      </>
    );
  }
  if (row.kind === 'manual') {
    return (
      <>
        <span className="mono">{row.version ?? 'unknown'}</span>
        {row.note && <div className="cell-detail quiet-note">{row.note}</div>}
        {row.detectable === false && (
          <div className="cell-detail quiet-note">no version feed</div>
        )}
      </>
    );
  }
  // detect
  if (row.latestPatch) {
    return (
      <>
        <span className="mono">
          {row.latestPatch.name}
          {row.latestPatch.qfeId ? ` [${row.latestPatch.qfeId}]` : ''}
        </span>
        <div className="cell-detail">
          {row.latestPatch.releaseDate ? `${row.latestPatch.releaseDate} · ` : ''}
          {row.versions ?? `${row.patchCount ?? 0} patch(es)`}
        </div>
        {row.note && <div className="cell-detail quiet-note">{row.note}</div>}
      </>
    );
  }
  if (row.versionSource === 'patch-fallback' && row.patchFallback) {
    return (
      <>
        <span className="mono">
          latest patch: {row.patchFallback.qfeId || row.patchFallback.name}
          {row.patchFallback.releaseDate ? ` (${row.patchFallback.releaseDate})` : ''}
        </span>
        <div className="cell-detail quiet-note">
          fallback · from patch feed (not a confirmed GA release)
        </div>
        {row.note && <div className="cell-detail">{row.note}</div>}
      </>
    );
  }
  return (
    <>
      <span className="mono">{row.version ?? 'unknown'}</span>
      {row.note && <div className="cell-detail">{row.note}</div>}
    </>
  );
}

// The unified Software list: one sortable/filterable table replacing the old
// Auto-downloaded / Detect-only / Manual pages. Rows arrive already
// sorted+filtered from App(). Keeps the SPOCC-style expandable Esri patch row.
function SoftwarePage({ rows, search = '', kindFilter = 'all', statusFilter = 'all' }) {
  // Collapse state for expandable patch-set rows (Esri), mirroring the SPOCC
  // audit collapsible. Keyed by the row id.
  const [expanded, setExpanded] = useState(() => new Set());
  const toggle = (key) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (!rows.length) {
    // Echo the active filters so it's clear why nothing matched.
    const active = [];
    if (search.trim()) active.push(`search “${search.trim()}”`);
    if (kindFilter !== 'all') active.push(`type ${KIND_META[kindFilter]?.label ?? kindFilter}`);
    if (statusFilter === 'updateAvailable') active.push('status Update available');
    return (
      <EmptyState
        icon="search"
        title="No matching software"
        description={
          active.length
            ? `Nothing matches ${active.join(', ')}. Try clearing a filter above.`
            : 'No software is tracked yet.'
        }
      />
    );
  }

  return (
    <section className="surface">
      <div className="section-heading">
        <div>
          <span className="eyebrow">All tracked software</span>
          <h2>Software</h2>
        </div>
        <span className="quiet-note">{rows.length} tracked</span>
      </div>
      <div className="table-wrap">
        <table className="data-table spocc-grouped">
          <thead>
            <tr>
              <th>Software</th>
              <th>Version</th>
              <th>Last updated</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const meta = KIND_META[row.kind] ?? KIND_META.detect;
              const groups =
                row.kind === 'detect' && Array.isArray(row.patchesByProduct)
                  ? row.patchesByProduct
                  : [];
              const hasGroups = groups.length > 0;
              const isOpen = expanded.has(row.id);
              const fresh = isNewThisWeek(row.lastUpdated);
              return (
                <Fragment key={row.id}>
                  <tr
                    className={`${hasGroups ? 'spocc-parent' : ''}${
                      row.updateAvailable ? ' row--warning' : ''
                    }`.trim() || undefined}
                    onClick={hasGroups ? () => toggle(row.id) : undefined}
                    aria-expanded={hasGroups ? isOpen : undefined}
                  >
                    <td>
                      <div className="repo-name">
                        {hasGroups && (
                          <calcite-icon
                            icon={isOpen ? 'chevron-down' : 'chevron-right'}
                            scale="s"
                          />
                        )}
                        <RepoIcon icon={meta.icon} />
                        <div>
                          <strong>{row.name}</strong>
                          <small>{row.source}</small>
                          <div className="tag-row">
                            {/* Detection-type tag: neutral base .status (gray),
                                reusing the existing badge, not a new palette. */}
                            <StatusBadge
                              state="neutral"
                              label={meta.label}
                              title={`${meta.label} detection`}
                            />
                            {/* "New this week" uses state="current" (green) —
                                the only success-tone state with CSS today. */}
                            {fresh && (
                              <StatusBadge
                                state="current"
                                label="new"
                                title="Updated within the last 7 days"
                              />
                            )}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <VersionCell row={row} />
                    </td>
                    <td>
                      <DateCell value={row.lastUpdated} />
                      {row.lastCheckedAt && row.lastCheckedAt !== row.lastUpdated && (
                        <div className="cell-detail" title={formatTime(row.lastCheckedAt)}>
                          checked {formatRelativeTime(row.lastCheckedAt)}
                        </div>
                      )}
                    </td>
                    <td>
                      <StatusBadge
                        state={statusBadgeState(row.status)}
                        label={row.status}
                        title={row.status}
                      />
                    </td>
                    <td>
                      <ActionCell row={row} />
                      {hasGroups && (
                        <div className="cell-detail spocc-expand-hint">
                          {isOpen ? 'Hide patches' : 'Show patches'}
                        </div>
                      )}
                    </td>
                  </tr>
                  {hasGroups &&
                    isOpen &&
                    groups.map((group) => {
                      const p = group.latestPatch || {};
                      return (
                        <tr key={`${row.id}:${group.product}`} className="spocc-version-row">
                          <td className="spocc-version-cell">
                            <strong>{group.product}</strong>
                            {p.isNew && (
                              <StatusBadge
                                state="success"
                                label="new"
                                title="Latest patch is new since the last check"
                              />
                            )}
                            <div className="cell-detail">
                              <span className="mono">
                                {p.name || '—'}
                                {p.qfeId ? ` [${p.qfeId}]` : ''}
                              </span>
                              {p.critical && (
                                <div className="cell-detail">
                                  <StatusBadge
                                    state="danger"
                                    label="critical"
                                    title="Critical patch"
                                  />
                                </div>
                              )}
                            </div>
                          </td>
                          <td>
                            <span className="mono">{p.version ?? '—'}</span>
                          </td>
                          <td>{p.releaseDate || '—'}</td>
                          <td>
                            {group.count > 1 && (
                              <span className="quiet-note">latest of {group.count}</span>
                            )}
                          </td>
                          <td>
                            <div className="cell-detail link-group">
                              <LinkCell url={p.url} label="Info" icon="launch" />
                              {p.fileUrl && (
                                <LinkCell url={p.fileUrl} label="Patch" icon="download" />
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Map a SPOCC approval status to a StatusBadge visual state + label.
function spoccBadge(status) {
  switch (status) {
    case 'approved':
      return { state: 'ready', label: 'approved' };
    case 'disapproved':
      return { state: 'danger', label: 'disapproved' };
    case 'This version not found':
      return { state: 'update', label: 'version not found' };
    case 'No known swid':
      return { state: 'neutral', label: 'no SWID' };
    case 'SPOCC request failed':
      return { state: 'danger', label: 'request failed' };
    default:
      return { state: 'neutral', label: status || 'unknown' };
  }
}

// Worst-case precedence for an app's rolled-up status across its versions:
// a single disapproved version makes the whole app "disapproved", etc.
const SPOCC_STATUS_PRIORITY = {
  disapproved: 4,
  'SPOCC request failed': 3,
  'This version not found': 2,
  'No known swid': 1,
  approved: 0,
};

function rollupStatus(versions) {
  let worst = versions[0]?.approvalStatus ?? 'unknown';
  let worstScore = SPOCC_STATUS_PRIORITY[worst] ?? -1;
  for (const v of versions) {
    const score = SPOCC_STATUS_PRIORITY[v.approvalStatus] ?? -1;
    if (score > worstScore) {
      worstScore = score;
      worst = v.approvalStatus;
    }
  }
  return worst;
}

// Group flat per-version audit rows into one entry per app, preserving the
// backend's newest-first version order.
function groupSpoccByApp(rows) {
  const groups = new Map();
  for (const r of rows) {
    const key = r.appId ?? r.depName ?? r.name;
    if (!groups.has(key)) {
      groups.set(key, { key, name: r.name, spoccName: r.spoccName, versions: [] });
    }
    groups.get(key).versions.push(r);
  }
  const list = Array.from(groups.values());
  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

function SpoccAudit({ rows, meta, audit, onRunAudit }) {
  const auditing = audit?.auditing;
  const lastRunAt = meta?.lastRunAt ?? null;
  const simulated = meta?.simulated !== false;
  const note = meta?.note ?? null;

  const approved = rows.filter((r) => r.approvalStatus === 'approved').length;
  const disapproved = rows.filter((r) => r.approvalStatus === 'disapproved').length;

  const groups = useMemo(() => groupSpoccByApp(rows), [rows]);
  // Per-app version-history summaries, keyed by the same group key as
  // groupSpoccByApp (appId → depName → name). Additive: absent summaries just
  // leave a group rendering exactly as before.
  const summaries = useMemo(() => {
    const map = new Map();
    for (const s of meta?.appSummaries ?? []) {
      map.set(s.appId, s);
    }
    return map;
  }, [meta?.appSummaries]);
  const [expanded, setExpanded] = useState(() => new Set());
  const toggle = (key) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // "Ahead of SPOCC only" filter: show just the apps whose latest fetched
  // version exceeds the approved one (summary.aheadOfApproved). The count drives
  // the control label and disables the toggle when nothing is ahead.
  const [showAheadOnly, setShowAheadOnly] = useState(false);
  const aheadCount = useMemo(
    () => groups.filter((g) => summaries.get(g.key)?.aheadOfApproved === true).length,
    [groups, summaries],
  );
  const visibleGroups =
    showAheadOnly && aheadCount > 0
      ? groups.filter((g) => summaries.get(g.key)?.aheadOfApproved === true)
      : groups;

  return (
    <section className="surface">
      <div className="section-heading">
        <div>
          <span className="eyebrow">Software approval</span>
          <h2>SPOCC dependency audit</h2>
        </div>
        <calcite-button
          appearance="solid"
          icon-start="refresh"
          scale="s"
          loading={auditing || undefined}
          disabled={auditing || undefined}
          onClick={onRunAudit}
        >
          Run audit now
        </calcite-button>
      </div>

      <dl className="detail-list">
        <div>
          <dt>Last audit</dt>
          <dd>{lastRunAt ? formatTime(lastRunAt) : 'Not run yet'}</dd>
        </div>
        <div>
          <dt>Result</dt>
          <dd>
            {rows.length
              ? `${rows.length} audited · ${approved} approved · ${disapproved} disapproved`
              : '—'}
          </dd>
        </div>
        <div>
          <dt>Mode</dt>
          <dd>{simulated ? 'Simulated (canned SPOCC data)' : 'Live SPOCC API'}</dd>
        </div>
      </dl>

      {simulated && (
        <p className="quiet-note">
          Running in simulated mode — approval results come from SPOCC's built-in sample data, not
          the live SPOCC system. Set real per-app SWIDs in <span className="mono">config/software.json</span>{' '}
          and run with SPOCC access (SBU / GitLab) for authoritative results.
        </p>
      )}

      {note && (
        <div className="inline-error">
          <calcite-icon icon="information" scale="s" />
          {note}
        </div>
      )}

      {rows.length ? (
        <>
          <label className="spocc-ahead-filter">
            <input
              type="checkbox"
              checked={showAheadOnly}
              disabled={aheadCount === 0}
              onChange={(event) => setShowAheadOnly(event.target.checked)}
            />
            <span>
              Ahead of SPOCC only{aheadCount > 0 ? ` (${aheadCount})` : ''}
            </span>
          </label>
        <div className="table-wrap">
          <table className="data-table spocc-grouped">
            <thead>
              <tr>
                <th>Software</th>
                <th>Versions</th>
                <th>Status</th>
                <th aria-label="Expand" />
              </tr>
            </thead>
            <tbody>
              {visibleGroups.map((group) => {
                const isOpen = expanded.has(group.key);
                const rolled = rollupStatus(group.versions);
                const badge = spoccBadge(rolled);
                const disapprovedCount = group.versions.filter(
                  (v) => v.approvalStatus === 'disapproved',
                ).length;
                const summary = summaries.get(group.key) ?? null;
                const ahead = summary?.aheadOfApproved === true;
                const hasConcern = rolled !== 'approved' || ahead;
                return (
                  <Fragment key={group.key}>
                    <tr
                      className={`spocc-parent${hasConcern ? ' row--warning' : ''}`}
                      onClick={() => toggle(group.key)}
                      aria-expanded={isOpen}
                    >
                      <td>
                        <div className="repo-name">
                          <calcite-icon
                            icon={isOpen ? 'chevron-down' : 'chevron-right'}
                            scale="s"
                          />
                          <RepoIcon icon="shield" />
                          <div>
                            <strong>{group.name}</strong>
                            {group.spoccName && <small>SPOCC: {group.spoccName}</small>}
                            {summary && (
                              <div className="spocc-summary">
                                {summary.approvedVersion ? (
                                  <StatusBadge
                                    state="current"
                                    label={`approved: ${summary.approvedVersion}`}
                                    title={`Newest SPOCC-approved version: ${summary.approvedVersion}`}
                                  />
                                ) : (
                                  <span className="quiet-note">
                                    No SPOCC-approved version yet
                                  </span>
                                )}
                                {ahead && (
                                  <StatusBadge
                                    state="update"
                                    label={`Ahead of SPOCC — submit ${
                                      summary.latestFetched ?? ''
                                    } for approval`}
                                    title={`The latest fetched version (${
                                      summary.latestFetched ?? '—'
                                    }) is ahead of the newest SPOCC-approved version (${
                                      summary.approvedVersion ?? '—'
                                    }). Submit it to SPOCC for approval.`}
                                  />
                                )}
                                {summary.versionsExceedingApproved?.length > 0 && (
                                  <div className="cell-detail">
                                    Fetched beyond approved:{' '}
                                    <span
                                      className="mono"
                                      title={summary.versionsExceedingApproved.join(', ')}
                                    >
                                      {summary.versionsExceedingApproved
                                        .slice(0, 5)
                                        .join(', ')}
                                      {summary.versionsExceedingApproved.length > 5
                                        ? ` +${
                                            summary.versionsExceedingApproved.length - 5
                                          } more`
                                        : ''}
                                    </span>
                                  </div>
                                )}
                                {summary.recentDisapproved?.length > 0 && (
                                  <div className="spocc-summary-dis">
                                    {summary.recentDisapproved.map((d) => (
                                      <div key={d.version} className="cell-detail">
                                        <StatusBadge
                                          state="danger"
                                          label={`disapproved: ${d.version}`}
                                          title={d.reason ?? 'disapproved'}
                                        />
                                        {d.reason && (
                                          <span className="spocc-dis-reason">
                                            {d.reason}
                                          </span>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td>
                        <span className="mono">{group.versions.length}</span>
                      </td>
                      <td>
                        <StatusBadge
                          state={badge.state}
                          label={
                            disapprovedCount
                              ? `${disapprovedCount} disapproved`
                              : badge.label
                          }
                          title={badge.label}
                        />
                      </td>
                      <td className="spocc-expand-hint">
                        {isOpen ? 'Hide versions' : 'Show versions'}
                      </td>
                    </tr>
                    {isOpen &&
                      group.versions.map((item) => {
                        const vbadge = spoccBadge(item.approvalStatus);
                        const vdis = item.approvalStatus === 'disapproved';
                        return (
                          <tr key={item.id} className="spocc-version-row">
                            <td className="spocc-version-cell">
                              <span className="mono">{item.version ?? '—'}</span>
                            </td>
                            <td>
                              <span className="mono spocc-swid">{item.swid ?? '—'}</span>
                            </td>
                            <td>
                              <StatusBadge
                                state={vbadge.state}
                                label={vbadge.label}
                                title={
                                  vdis && item.disapprovalReason
                                    ? item.disapprovalReason
                                    : vbadge.label
                                }
                              />
                              {vdis && item.disapprovalReason && (
                                <div className="cell-detail">{item.disapprovalReason}</div>
                              )}
                            </td>
                            <td>
                              {item.approvedVersions?.length ? (
                                <span
                                  className="cell-detail"
                                  title={item.approvedVersions.join(', ')}
                                >
                                  {item.approvedVersions.slice(0, 5).join(', ')}
                                  {item.approvedVersions.length > 5
                                    ? ` +${item.approvedVersions.length - 5} more`
                                    : ''}
                                </span>
                              ) : (
                                <span className="quiet-note">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      ) : (
        <EmptyState
          icon="shield"
          title="No audit results yet"
          description="Run a fetch cycle so software is delivered to Nexus, then run an audit — or click “Run audit now”."
        />
      )}
    </section>
  );
}

function GuideSection({ eyebrow, title, children }) {
  return (
    <section className="surface">
      <div className="section-heading">
        <div>
          {eyebrow && <span className="eyebrow">{eyebrow}</span>}
          <h2>{title}</h2>
        </div>
      </div>
      <div className="guide-body">{children}</div>
    </section>
  );
}

function HelpGuide({ setPage, spoccEnabled }) {
  return (
    <>
      <GuideSection eyebrow="Getting started" title="What Software Fetcher does">
        <p>
          Software Fetcher watches for the latest <strong>stable</strong> releases of the
          applications you track. For most apps it downloads the installer and delivers it to your
          destinations (a local/UNC folder and/or a Nexus repository). For apps that can’t be
          auto-downloaded — licensed products or bot-blocked sites — it runs in{' '}
          <strong>detect-only</strong> mode: it still tells you a new version is out so you can grab
          it yourself.
        </p>
        <p>
          It runs on a daily schedule and can also be triggered by hand. Use the{' '}
          <strong>Run check now</strong> button in the page header (or on the Overview page) to run
          a full cycle immediately.
        </p>
      </GuideSection>

      <GuideSection eyebrow="Navigation" title="The pages">
        <ul className="guide-list">
          <li>
            <button className="text-button" onClick={() => setPage('overview')}>Overview</button>
            {' '}— a summary of everything tracked: totals, which downloads have a newer version,
            the last fetch cycle, and the Nexus cleanup controls.
          </li>
          <li>
            <button className="text-button" onClick={() => setPage('software')}>Software</button>
            {' '}— one unified list of everything tracked, with a tag on each row showing how its
            version is found:
            {' '}<strong>Auto</strong> (installer fetched automatically and delivered — shows the
            downloaded version and where it landed, a folder path or a clickable Nexus link),
            {' '}<strong>Detect</strong> (a new version is <em>reported</em> but never downloaded,
            e.g. scrape sources — grab it yourself from the linked page), and
            {' '}<strong>Manual</strong> (licensed or blocked installers obtained by hand, detected
            where a feed exists, with a note on why they’re manual). Sort by last updated, name, or
            update status, and filter by type or “update available”.
          </li>
          {spoccEnabled && (
          <li>
            <button className="text-button" onClick={() => setPage('spocc')}>SPOCC Audit</button>
            {' '}— approval status (approved / disapproved) of the software delivered to Nexus,
            checked against SPOCC. See its own section below.
          </li>
          )}
        </ul>
      </GuideSection>

      <GuideSection eyebrow="Running checks" title="Fetch cycles & the schedule">
        <p>
          A <strong>fetch cycle</strong> checks every enabled app, downloads new versions, delivers
          them, applies Nexus retention, and runs the SPOCC audit. Trigger one anytime with{' '}
          <strong>Run check now</strong>; only one runs at a time (a second trigger is ignored while
          one is in progress). Use <strong>Refresh</strong> to reload the dashboard data without
          running a cycle.
        </p>
        <p>
          The daily schedule is a cron expression (default <span className="mono">0 9 * * *</span> —
          09:00 daily). It runs automatically as long as the server/container is up. The last run’s
          result — and any errors — appear on the Overview page under “Fetch cycle”.
        </p>
        <p className="quiet-note">
          Never downgrades: for versioned sources the fetcher only downloads a version strictly
          newer than what it already has, so it never replaces a newer installer with an older one.
        </p>
      </GuideSection>

      <GuideSection eyebrow="Where files go" title="Destinations">
        <p>
          Each downloaded installer is delivered to one or more <strong>destinations</strong>,
          configured in <span className="mono">config/software.json</span>:
        </p>
        <ul className="guide-list">
          <li>
            <strong>Folder</strong> — copies the installer to a local or UNC path. The version is
            appended to the filename so every version is kept side by side.
          </li>
          <li>
            <strong>Nexus</strong> — uploads to a Nexus raw (hosted) repository. Credentials come
            from the <span className="mono">NEXUS_URL</span> / <span className="mono">NEXUS_USERNAME</span> /{' '}
            <span className="mono">NEXUS_PASSWORD</span> environment variables (never the config
            file).
          </li>
        </ul>
        <p>
          You can enable either or both. The <strong>Location</strong> column on the Auto-downloaded
          page reflects only the destinations currently enabled.
        </p>
      </GuideSection>

      <GuideSection eyebrow="Nexus cleanup" title="Retention & purge">
        <p>
          When a Nexus destination has <strong>retention</strong> enabled, each cycle can delete
          superseded versions — keeping the newest few per app and removing older ones past an age
          window. On the Overview page:
        </p>
        <ul className="guide-list">
          <li><strong>Preview</strong> — lists what <em>would</em> be deleted, without deleting anything (a dry run).</li>
          <li><strong>Purge now</strong> — actually deletes the superseded versions.</li>
        </ul>
        <p className="quiet-note">
          Purge is destructive but always keeps the configured minimum number of newest versions,
          so the current installer is never removed. Folder destinations are never purged.
        </p>
      </GuideSection>

      {spoccEnabled && (
      <GuideSection eyebrow="Approval checking" title="SPOCC dependency audit">
        <p>
          The <button className="text-button" onClick={() => setPage('spocc')}>SPOCC Audit</button>{' '}
          page checks the software delivered to Nexus against SPOCC (the software-approval system)
          and shows, per app: the version, its SWID, the approval status, and the approved versions.
          The audit runs automatically at the end of each daily cycle and can be run on demand with{' '}
          <strong>Run audit now</strong>.
        </p>
        <p>
          <strong>Approval statuses:</strong> <em>approved</em> (cleared for use),{' '}
          <em>disapproved</em> (with a reason), <em>version not found</em> (the SWID is known but
          this version isn’t in SPOCC yet), and <em>no SWID</em> (the app needs a SWID assigned in
          config).
        </p>
        <p className="quiet-note">
          By default the audit runs in <strong>simulated mode</strong> using SPOCC’s built-in sample
          data — the real SPOCC API is only reachable from SBU or a GitLab pipeline. Set real
          per-app SWIDs and run with SPOCC access for authoritative results.
        </p>
      </GuideSection>
      )}

      <GuideSection eyebrow="Alerts" title="Run summaries & notifications">
        <p>
          After every run the tool logs a one-line summary and can email it (when SMTP is
          configured) with a table of what was fetched and which manual/detect items changed.
          Desktop notifications fire for new versions where supported. The same information is
          always written to the logs.
        </p>
      </GuideSection>

      <GuideSection eyebrow="Adding software" title="Configuring what’s tracked">
        <p>
          Software is defined in <span className="mono">config/software.json</span>. Adding an app
          is usually just a new entry — no code changes. Each entry has a{' '}
          <span className="mono">source</span> that says how its version is found:
        </p>
        <ul className="guide-list">
          <li><strong>github</strong> — latest release from a GitHub repo.</li>
          <li><strong>direct</strong> — a stable, usually unversioned download URL.</li>
          <li><strong>json-feed</strong> — reads a version from a JSON document and builds the URL.</li>
          <li><strong>scrape</strong> — extracts a version from an HTML/text page with a regex (detect-only).</li>
          <li><strong>sourceforge</strong> — uses a project’s best-release API.</li>
          <li><strong>esri-patches</strong> — tracks Esri’s patch feed.</li>
          <li><strong>manual</strong> — can’t be auto-fetched; detected where a feed exists.</li>
        </ul>
        <p className="quiet-note">
          Full field-by-field reference lives in the project README and{' '}
          <span className="mono">docs/</span>. Secrets (Nexus, SMTP, SPOCC) are always read from
          environment variables, never the config file.
        </p>
      </GuideSection>
    </>
  );
}

function Overview({ model, onRunCheck, run, setPage, onPurge, purge }) {
  const purgeBusy = purge.running || purge.purging;
  const counts = model?.counts ?? { downloaded: 0, detect: 0, manual: 0 };
  const downloaded = model?.downloaded ?? [];
  const detect = model?.detect ?? [];
  const manual = model?.manual ?? [];

  const total = counts.downloaded + counts.detect + counts.manual;
  const updatesAvailable =
    downloaded.filter((item) => item.updateAvailable).length +
    detect.length +
    manual.filter((item) => item.detectable).length;
  const attention = downloaded.filter((item) => item.updateAvailable);
  // Missing/undefined flag (older payloads) counts as enabled.
  const downloadsEnabled = model?.downloads?.enabled !== false;

  return (
    <>
      <section className="metrics" aria-label="Software summary">
        <Stat label="Tracked software" value={total} detail={`${model?.destinations ?? 'folder'}`} />
        <Stat
          label="Auto-downloaded"
          value={counts.downloaded}
          tone="success"
          detail={`${downloaded.filter((item) => item.updateAvailable).length} with newer versions`}
        />
        <Stat
          label="Updates available"
          value={updatesAvailable}
          tone="warning"
          detail="Detect-only + manual + newer downloads"
        />
        <Stat
          label="Manual / detect-only"
          value={counts.detect + counts.manual}
          tone="brand"
          detail={`${counts.detect} detect-only / ${counts.manual} manual`}
        />
      </section>

      <section className="surface">
        <div className="section-heading">
          <div>
            <span className="eyebrow">Attention required</span>
            <h2>Downloads with a newer version</h2>
          </div>
          <button className="text-button" onClick={() => setPage('software')}>
            View all software <calcite-icon icon="arrow-right" scale="s" />
          </button>
        </div>
        {attention.length ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Software</th>
                  <th>Downloaded</th>
                  <th>Available</th>
                  <th>Last checked</th>
                </tr>
              </thead>
              <tbody>
                {attention.map((item) => (
                  <tr key={item.id} className="row--warning">
                    <td>
                      <div className="repo-name">
                        <RepoIcon icon="download-to" />
                        <div>
                          <strong>{item.name}</strong>
                          <small>{item.source}</small>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span className="mono">{item.fetchedVersion ?? '—'}</span>
                    </td>
                    <td>
                      <StatusBadge state="update" label={item.latestVersion} />
                    </td>
                    <td>
                      <DateCell value={item.lastCheckedAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="surface--compact">
            <span className="ready-label">
              <calcite-icon icon="check-circle" />
              Every auto-downloaded app is on its latest fetched version.
            </span>
          </div>
        )}
      </section>

      <section className="activity-grid">
        <div className="surface surface--compact">
          <div className="section-heading">
            <div>
              <span className="eyebrow">Monitor</span>
              <h2>Fetch cycle</h2>
            </div>
            <calcite-button
              appearance="outline"
              icon-start="play"
              scale="s"
              loading={run.running || undefined}
              disabled={run.running || undefined}
              onClick={onRunCheck}
            >
              Run check now
            </calcite-button>
          </div>
          <dl className="detail-list">
            <div>
              <dt>Status</dt>
              <dd>{run.running ? 'Check in progress…' : 'Idle'}</dd>
            </div>
            <div>
              <dt>Last completed</dt>
              <dd>{run.lastRun?.finishedAt ? formatTime(run.lastRun.finishedAt) : 'Not run this session'}</dd>
            </div>
            <div>
              <dt>Last result</dt>
              <dd>
                {run.lastRun?.ok && run.lastRun.summary
                  ? `${run.lastRun.summary.downloaded} downloaded · ${run.lastRun.summary.available} available · ${run.lastRun.summary.errors} error(s)`
                  : run.lastRun?.error
                    ? 'Failed'
                    : '—'}
              </dd>
            </div>
          </dl>
          {!downloadsEnabled && (
            <p className="quiet-note" role="status">
              <StatusBadge state="update" label="Downloads disabled" />{' '}
              Software downloads are disabled in this environment; versions are checked but nothing is downloaded.
            </p>
          )}
          {run.lastRun?.error && (
            <div className="inline-error">
              <calcite-icon icon="exclamation-mark-triangle" scale="s" />
              {run.lastRun.error}
            </div>
          )}
          {run.lastRun?.ok && run.lastRun.summary?.errorList?.length > 0 && (
            <details style={{ marginTop: '8px' }}>
              <summary className="text-button" style={{ cursor: 'pointer' }}>
                <calcite-icon icon="exclamation-mark-triangle" scale="s" />
                <span>{run.lastRun.summary.errors} error(s) in the last run</span>
              </summary>
              <ul className="activity-list" style={{ marginTop: '8px' }}>
                {run.lastRun.summary.errorList.map((err, i) => (
                  <li key={i}>
                    <span className="activity-icon activity-icon--danger">
                      <calcite-icon icon="x" scale="s" />
                    </span>
                    <span>
                      <small>{err}</small>
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {model?.nexusRetention?.available && (
            <>
              <div className="section-heading" style={{ marginTop: '10px' }}>
                <div>
                  <span className="eyebrow">Nexus retention</span>
                  <h2>Clean up old versions</h2>
                </div>
                <div className="action-group">
                  <calcite-button
                    appearance="outline"
                    icon-start="trash"
                    scale="s"
                    loading={purgeBusy || undefined}
                    disabled={purgeBusy || undefined}
                    onClick={() => onPurge(true)}
                  >
                    Preview
                  </calcite-button>
                  <calcite-button
                    appearance="solid"
                    icon-start="trash"
                    scale="s"
                    loading={purgeBusy || undefined}
                    disabled={purgeBusy || undefined}
                    onClick={() => onPurge(false)}
                  >
                    Purge now
                  </calcite-button>
                </div>
              </div>
              <p className="quiet-note">
                Deletes superseded versions from{' '}
                <span className="mono">{model.nexusRetention.repo}</span>, keeping the newest{' '}
                {model.nexusRetention.keepMinimum} per app
                {model.nexusRetention.purgeAfter
                  ? ` and anything newer than ${model.nexusRetention.purgeAfter}`
                  : ''}
                . <strong>Preview</strong> lists what would be removed without deleting.
              </p>
              {purge.lastPurge && (
                <dl className="detail-list">
                  <div>
                    <dt>Last {purge.lastPurge.dryRun ? 'preview' : 'purge'}</dt>
                    <dd>
                      {purge.lastPurge.ok
                        ? purge.lastPurge.noop
                          ? 'Nothing to purge'
                          : `${purge.lastPurge.dryRun ? 'Would delete' : 'Deleted'} ${purge.lastPurge.summary.deleted} · kept ${purge.lastPurge.summary.kept} · ${purge.lastPurge.summary.errors} error(s)`
                        : `Failed: ${purge.lastPurge.error ?? 'unknown error'}`}
                    </dd>
                  </div>
                </dl>
              )}
            </>
          )}
        </div>
        <div className="surface surface--compact">
          <div className="section-heading">
            <div>
              <span className="eyebrow">Sources</span>
              <h2>How software is tracked</h2>
            </div>
          </div>
          <ul className="activity-list">
            <li>
              <span className="activity-icon activity-icon--success">
                <calcite-icon icon="download-to" scale="s" />
              </span>
              <span>
                <strong>{counts.downloaded} auto-downloaded</strong>
                <small>github · direct · json-feed · sourceforge — fetched and delivered</small>
              </span>
            </li>
            <li>
              <span className="activity-icon">
                <calcite-icon icon="search" scale="s" />
              </span>
              <span>
                <strong>{counts.detect} detect-only</strong>
                <small>scrape / detect-mode — new versions reported, not downloaded</small>
              </span>
            </li>
            <li>
              <span className="activity-icon">
                <calcite-icon icon="lock" scale="s" />
              </span>
              <span>
                <strong>{counts.manual} manual</strong>
                <small>licensed or blocked — obtained by hand, detected where possible</small>
              </span>
            </li>
          </ul>
        </div>
      </section>
    </>
  );
}

function matchesSearch(item, term) {
  if (!term) return true;
  const haystack = `${item.name ?? ''} ${item.source ?? ''}`.toLowerCase();
  return haystack.includes(term.toLowerCase());
}

export default function App() {
  const [theme, setTheme] = useState(resolveInitialTheme);
  const [navOpen, setNavOpen] = useState(false);
  const [page, setPage] = useState('overview');
  const [model, setModel] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [search, setSearch] = useState('');
  // Unified Software list controls.
  const [sortBy, setSortBy] = useState('lastUpdated'); // 'lastUpdated' | 'name' | 'status'
  const [kindFilter, setKindFilter] = useState('all'); // 'all' | 'auto' | 'detect' | 'manual'
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'updateAvailable'
  const [run, setRun] = useState({ running: false, lastRun: null });
  const [purge, setPurge] = useState({ running: false, lastPurge: null });
  const [audit, setAudit] = useState({ auditing: false, lastAudit: null });

  const pollTimer = useRef(null);
  const purgeTimer = useRef(null);
  const auditTimer = useRef(null);
  // True only while THIS browser initiated the in-progress run, so we show the
  // "complete" notice for a user click but stay quiet for a scheduler-driven
  // cycle we're merely observing.
  const runStartedByUi = useRef(false);
  const purgeStartedByUi = useRef(false);
  const auditStartedByUi = useRef(false);
  // Refs to the latest poll fns, so the mount effect can start polling without
  // depending on their identity (they're defined later in the component).
  const pollRunRef = useRef(null);
  const pollPurgeRef = useRef(null);
  const pollAuditRef = useRef(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage failures (private mode etc.)
    }
  }, [theme]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getStatus();
      setModel(data);
      setLoadError(null);
    } catch (error) {
      setLoadError(error.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    // On load, reflect any in-progress cycle (e.g. the scheduler's startup run)
    // AND start polling so the spinner clears when it finishes — otherwise the
    // button would show "in progress" forever.
    getRunStatus()
      .then((status) => {
        setRun(status);
        if (status.running) pollRunRef.current?.();
      })
      .catch(() => {});
    getPurgeStatus()
      .then((status) => {
        setPurge(status);
        if (status.purging) pollPurgeRef.current?.();
      })
      .catch(() => {});
    getSpoccStatus()
      .then((status) => {
        setAudit(status);
        if (status.auditing) pollAuditRef.current?.();
      })
      .catch(() => {});
  }, [refresh]);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  const stopPurgePolling = useCallback(() => {
    if (purgeTimer.current) {
      clearInterval(purgeTimer.current);
      purgeTimer.current = null;
    }
  }, []);

  const stopAuditPolling = useCallback(() => {
    if (auditTimer.current) {
      clearInterval(auditTimer.current);
      auditTimer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);
  useEffect(() => stopPurgePolling, [stopPurgePolling]);
  useEffect(() => stopAuditPolling, [stopAuditPolling]);

  const pollRun = useCallback(() => {
    stopPolling();
    pollTimer.current = setInterval(async () => {
      try {
        const status = await getRunStatus();
        setRun(status);
        if (!status.running) {
          // The cycle finished (whether ours or the background scheduler's).
          // Always stop polling and clear the spinner; only announce a result
          // for a run this browser started.
          stopPolling();
          const uiRun = runStartedByUi.current;
          runStartedByUi.current = false;
          if (uiRun) {
            if (status.lastRun?.ok) {
              const summary = status.lastRun.summary;
              setNotice({
                tone: 'success',
                message: `Check complete: ${summary.downloaded} downloaded, ${summary.available} available, ${summary.errors} error(s).`,
              });
            } else if (status.lastRun) {
              setNotice({ tone: 'error', message: `Run failed: ${status.lastRun.error ?? 'unknown error'}` });
            }
          }
          // Refresh the data either way — a scheduler cycle may have changed it.
          refresh();
        }
      } catch {
        stopPolling();
        runStartedByUi.current = false;
        setRun((current) => ({ ...current, running: false }));
        setNotice({ tone: 'error', message: 'Lost connection while polling the fetch cycle.' });
      }
    }, RUN_POLL_INTERVAL_MS);
  }, [refresh, stopPolling]);

  const runCheck = useCallback(async () => {
    setNotice(null);
    setRun((current) => ({ ...current, running: true }));
    try {
      await triggerRun();
      runStartedByUi.current = true; // our click started this run
      pollRun();
    } catch (error) {
      if (error.status === 409) {
        // Something else (the scheduler, or another tab) is already running.
        // Don't claim this as our run; just observe until it finishes.
        setNotice({ tone: 'error', message: 'A check is already in progress.' });
        setRun((current) => ({ ...current, running: true }));
        pollRun();
      } else {
        setRun((current) => ({ ...current, running: false }));
        setNotice({ tone: 'error', message: `Could not start the check: ${error.message}` });
      }
    }
  }, [pollRun]);

  const pollPurge = useCallback(() => {
    stopPurgePolling();
    purgeTimer.current = setInterval(async () => {
      try {
        const status = await getPurgeStatus();
        setPurge(status);
        if (!status.purging) {
          stopPurgePolling();
          const uiPurge = purgeStartedByUi.current;
          purgeStartedByUi.current = false;
          const last = status.lastPurge;
          if (uiPurge) {
            if (last?.ok) {
              const verb = last.dryRun ? 'Preview' : 'Purge';
              if (last.noop) {
                setNotice({ tone: 'success', message: `${verb} complete: nothing to purge.` });
              } else {
                const s = last.summary;
                setNotice({
                  tone: 'success',
                  message: `${verb} complete: ${last.dryRun ? 'would delete' : 'deleted'} ${s.deleted}, kept ${s.kept}, ${s.errors} error(s).`,
                });
                if (!last.dryRun) refresh();
              }
            } else if (last) {
              setNotice({ tone: 'error', message: `Purge failed: ${last.error ?? 'unknown error'}` });
            }
          }
        }
      } catch {
        stopPurgePolling();
        purgeStartedByUi.current = false;
        setPurge((current) => ({ ...current, running: false }));
        setNotice({ tone: 'error', message: 'Lost connection while polling the purge.' });
      }
    }, RUN_POLL_INTERVAL_MS);
  }, [refresh, stopPurgePolling]);

  const runPurge = useCallback(
    async (dryRun) => {
      setNotice(null);
      setPurge((current) => ({ ...current, running: true }));
      try {
        await triggerPurge({ dryRun });
        purgeStartedByUi.current = true; // our click started this purge
        pollPurge();
      } catch (error) {
        if (error.status === 409) {
          setNotice({ tone: 'error', message: 'A purge is already in progress.' });
          setPurge((current) => ({ ...current, running: true }));
          pollPurge();
        } else {
          setPurge((current) => ({ ...current, running: false }));
          setNotice({ tone: 'error', message: `Could not start the purge: ${error.message}` });
        }
      }
    },
    [pollPurge],
  );

  const pollAudit = useCallback(() => {
    stopAuditPolling();
    auditTimer.current = setInterval(async () => {
      try {
        const status = await getSpoccStatus();
        setAudit(status);
        if (!status.auditing) {
          // The audit finished (whether ours or a background fetch cycle's).
          stopAuditPolling();
          const uiAudit = auditStartedByUi.current;
          auditStartedByUi.current = false;
          if (uiAudit) {
            const last = status.lastAudit;
            if (last?.ok) {
              const s = last.summary;
              setNotice({
                tone: 'success',
                message: `Audit complete: ${s.audited} audited, ${s.approved} approved, ${s.disapproved} disapproved.`,
              });
            } else if (last) {
              setNotice({ tone: 'error', message: `Audit failed: ${last.error ?? 'unknown error'}` });
            }
          }
          // Refresh so the SPOCC page reflects the new results.
          refresh();
        }
      } catch {
        stopAuditPolling();
        auditStartedByUi.current = false;
        setAudit((current) => ({ ...current, auditing: false }));
        setNotice({ tone: 'error', message: 'Lost connection while polling the SPOCC audit.' });
      }
    }, RUN_POLL_INTERVAL_MS);
  }, [refresh, stopAuditPolling]);

  const runAudit = useCallback(async () => {
    setNotice(null);
    setAudit((current) => ({ ...current, auditing: true }));
    try {
      await triggerSpoccAudit();
      auditStartedByUi.current = true; // our click started this audit
      pollAudit();
    } catch (error) {
      if (error.status === 409) {
        // A fetch cycle or another tab is already auditing; just observe.
        setNotice({ tone: 'error', message: 'An audit is already in progress.' });
        setAudit((current) => ({ ...current, auditing: true }));
        pollAudit();
      } else {
        setAudit((current) => ({ ...current, auditing: false }));
        setNotice({ tone: 'error', message: `Could not start the audit: ${error.message}` });
      }
    }
  }, [pollAudit]);

  // Keep refs to the latest poll fns so the mount effect can start polling an
  // already-in-progress cycle without depending on their identity.
  useEffect(() => {
    pollRunRef.current = pollRun;
    pollPurgeRef.current = pollPurge;
    pollAuditRef.current = pollAudit;
  }, [pollRun, pollPurge, pollAudit]);

  const counts = model?.counts ?? { downloaded: 0, detect: 0, manual: 0, spocc: 0 };
  // Missing/undefined flag (older payloads) counts as enabled.
  const spoccEnabled = model?.spocc?.enabled !== false;

  const filtered = useMemo(() => {
    if (!model) return { spocc: [] };
    return {
      spocc: (model.spocc?.apps ?? []).filter((item) => matchesSearch(item, search)),
    };
  }, [model, search]);

  // Priority order for the "Update status" sort (most actionable first).
  const STATUS_SORT_PRIORITY = {
    'update available': 3,
    detected: 2,
    manual: 1,
    'up to date': 0,
  };

  // The merged, filtered, and sorted unified Software list.
  const unifiedRows = useMemo(() => {
    const rows = buildUnifiedRows(model).filter((row) => {
      if (!matchesSearch(row, search)) return false;
      if (kindFilter !== 'all' && row.kind !== kindFilter) return false;
      if (statusFilter === 'updateAvailable' && !row.updateAvailable) return false;
      return true;
    });
    const sorted = [...rows];
    if (sortBy === 'name') {
      sorted.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
    } else if (sortBy === 'status') {
      sorted.sort(
        (a, b) =>
          (STATUS_SORT_PRIORITY[b.status] ?? -1) - (STATUS_SORT_PRIORITY[a.status] ?? -1),
      );
    } else {
      // lastUpdated DESC (newest first); rows with no timestamp sort last.
      sorted.sort((a, b) => {
        const ta = a.lastUpdated ? new Date(a.lastUpdated).getTime() : -Infinity;
        const tb = b.lastUpdated ? new Date(b.lastUpdated).getTime() : -Infinity;
        return tb - ta;
      });
    }
    return sorted;
    // STATUS_SORT_PRIORITY is a module-stable literal; safe to omit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, search, kindFilter, statusFilter, sortBy]);

  const [title, subtitle] = pageDetails[page];
  const showToolbar = ['software', 'spocc'].includes(page);
  const resultCount =
    page === 'software'
      ? unifiedRows.length
      : page === 'spocc'
        ? filtered.spocc.length
        : 0;
  // Total (unfiltered) count for the current page, so the toolbar can show
  // "N of TOTAL shown" and reveal a Clear-filters link only when a filter is on.
  const totalCount =
    page === 'software'
      ? counts.downloaded + counts.detect + counts.manual
      : page === 'spocc'
        ? (model?.spocc?.apps ?? []).length
        : 0;
  const filtersActive =
    search.trim() !== '' ||
    (page === 'software' && (kindFilter !== 'all' || statusFilter !== 'all'));
  const clearFilters = useCallback(() => {
    setSearch('');
    setKindFilter('all');
    setStatusFilter('all');
  }, []);

  return (
    <div className={`app-shell app-shell--${theme} calcite-mode-${theme}`}>
      <header className="topbar">
        <div className="brand">
          <button
            className="mobile-menu"
            aria-label="Toggle navigation"
            onClick={() => setNavOpen(!navOpen)}
          >
            <calcite-icon icon="hamburger" />
          </button>
          <div className="brand__mark">
            <calcite-icon icon="download-to" />
          </div>
          <div>
            <strong>Software Fetcher</strong>
            <span>Release tracking &amp; delivery</span>
          </div>
        </div>
        <div className="environment">
          <span className="environment__label">Delivery</span>
          <span className="environment__route">
            <strong>Sources</strong>
            <calcite-icon icon="arrow-right" scale="s" />
            <strong>{model?.destinations ?? 'folder'}</strong>
          </span>
        </div>
        <div className="topbar__actions">
          <span className="data-source">Live data</span>
          <button
            className="theme-toggle"
            aria-label={`Use ${theme === 'dark' ? 'light' : 'dark'} mode`}
            title={`Use ${theme === 'dark' ? 'light' : 'dark'} mode`}
            onClick={() => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))}
          >
            <calcite-icon icon={theme === 'dark' ? 'brightness' : 'moon'} />
          </button>
          <div className="user">
            <span className="user__avatar">{initials('Software Fetcher')}</span>
            <span>
              <strong>Dashboard</strong>
              <small>Read only</small>
            </span>
            <calcite-icon icon="chevron-down" scale="s" />
          </div>
        </div>
      </header>
      <div className="shell-body">
        <aside className={`sidebar ${navOpen ? 'sidebar--open' : ''}`}>
          <nav aria-label="Primary navigation">
            {navigationItems.filter((item) => spoccEnabled || item.id !== 'spocc').map((item) => {
              const badge =
                item.id === 'software'
                  ? counts.downloaded + counts.detect + counts.manual
                  : item.id === 'spocc'
                    ? counts.spocc
                    : null;
              return (
                <button
                  key={item.id}
                  className={page === item.id ? 'nav-item nav-item--active' : 'nav-item'}
                  onClick={() => {
                    setPage(item.id);
                    setNavOpen(false);
                  }}
                >
                  <calcite-icon icon={item.icon} />
                  <span>{item.label}</span>
                  {badge ? <span className="nav-count nav-count--brand">{badge}</span> : null}
                </button>
              );
            })}
          </nav>
          <div className="sidebar__footer">
            <div className="system-state">
              <span className="pulse" />
              <span>
                <strong>{loadError ? 'Backend unreachable' : 'Connected'}</strong>
                <small>
                  {model?.generatedAt ? `Updated ${formatRelativeTime(model.generatedAt)}` : 'Loading…'}
                </small>
              </span>
            </div>
          </div>
        </aside>
        <main className="workspace">
          <div className="page-heading">
            <div>
              <span className="eyebrow">{model?.destinations ?? 'software-fetcher'}</span>
              <h1>{title}</h1>
              <p>{subtitle}</p>
            </div>
            <div className="page-heading__actions">
              <calcite-button
                appearance="solid"
                icon-start="play"
                loading={run.running || undefined}
                disabled={run.running || undefined}
                onClick={runCheck}
              >
                Run check now
              </calcite-button>
              <calcite-button
                appearance="outline"
                icon-start="refresh"
                loading={loading || undefined}
                onClick={refresh}
              >
                Refresh
              </calcite-button>
            </div>
          </div>

          {notice && (
            <div className={`notice notice--${notice.tone}`}>
              <calcite-icon icon={notice.tone === 'error' ? 'exclamation-mark-triangle' : 'check-circle'} />
              <span>{notice.message}</span>
              <button aria-label="Dismiss" onClick={() => setNotice(null)}>
                <calcite-icon icon="x" scale="s" />
              </button>
            </div>
          )}
          {loadError && (
            <div className="notice notice--error">
              <calcite-icon icon="exclamation-mark-triangle" />
              <span>
                Could not reach the fetcher server: {loadError}. Start it with{' '}
                <span className="mono">npm run ui</span> (port 8787).
              </span>
              <button aria-label="Dismiss" onClick={() => setLoadError(null)}>
                <calcite-icon icon="x" scale="s" />
              </button>
            </div>
          )}

          {showToolbar && (
            <div className="toolbar">
              <div className="search-box">
                <calcite-icon icon="search" scale="s" />
                <input
                  aria-label="Search software"
                  placeholder="Search software"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              {page === 'software' && (
                <>
                  <select
                    aria-label="Sort software"
                    value={sortBy}
                    onChange={(event) => setSortBy(event.target.value)}
                  >
                    <option value="lastUpdated">Sort: Last updated</option>
                    <option value="name">Sort: Software name (A–Z)</option>
                    <option value="status">Sort: Update status</option>
                  </select>
                  <select
                    aria-label="Filter by detection type"
                    value={kindFilter}
                    onChange={(event) => setKindFilter(event.target.value)}
                  >
                    <option value="all">
                      Type: All ({counts.downloaded + counts.detect + counts.manual})
                    </option>
                    <option value="auto">Type: Auto ({counts.downloaded})</option>
                    <option value="detect">Type: Detect ({counts.detect})</option>
                    <option value="manual">Type: Manual ({counts.manual})</option>
                  </select>
                  <select
                    aria-label="Filter by update status"
                    value={statusFilter}
                    onChange={(event) => setStatusFilter(event.target.value)}
                  >
                    <option value="all">Status: All</option>
                    <option value="updateAvailable">Update available only</option>
                  </select>
                </>
              )}
              <span className="result-count">
                {filtersActive
                  ? `${resultCount} of ${totalCount} shown`
                  : `${resultCount} items`}
              </span>
              {filtersActive && (
                <button type="button" className="text-button clear-filters" onClick={clearFilters}>
                  Clear filters
                </button>
              )}
            </div>
          )}

          {loading && !model ? (
            <EmptyState
              icon="refresh"
              title="Loading software status"
              description="Requesting the latest tracked versions from the fetcher server."
            />
          ) : (
            <>
              {page === 'overview' && (
                <Overview
                  model={model}
                  onRunCheck={runCheck}
                  run={run}
                  setPage={setPage}
                  onPurge={runPurge}
                  purge={purge}
                />
              )}
              {page === 'software' && (
                <SoftwarePage
                  rows={unifiedRows}
                  search={search}
                  kindFilter={kindFilter}
                  statusFilter={statusFilter}
                />
              )}
              {page === 'spocc' && spoccEnabled && (
                <SpoccAudit
                  rows={filtered.spocc}
                  meta={model?.spocc}
                  audit={audit}
                  onRunAudit={runAudit}
                />
              )}
              {page === 'spocc' && !spoccEnabled && (
                <EmptyState
                  icon="certificate"
                  title="SPOCC auditing is disabled"
                  description="SPOCC auditing is disabled in this environment."
                />
              )}
              {page === 'upload' && <UploadPage model={model} />}
              {page === 'guide' && <HelpGuide setPage={setPage} spoccEnabled={spoccEnabled} />}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
