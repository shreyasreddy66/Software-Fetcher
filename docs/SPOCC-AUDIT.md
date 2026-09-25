# SPOCC Dependency Audit

The Software Fetcher can audit the installers it delivers to Nexus against
**SPOCC** — the NGA software-approval system — and surface each item's approval
status in the dashboard. This page explains what the audit does, how it works,
and how to configure and run it.

---

## What it does

For every piece of software the fetcher has delivered to **Nexus**, the audit
asks SPOCC whether that specific version is **approved** for use on-site. The
results appear on the **SPOCC Audit** page of the dashboard, showing per app:

- **Software** — the app name (and the matching SPOCC product name).
- **Version** — the version currently delivered to Nexus.
- **SWID** — the SPOCC software ID used to look the product up.
- **Approval status** — approved, disapproved (with reason), or one of the
  informational states below.
- **Approved versions** — the versions SPOCC has approved, so you know what to
  upgrade to.

The page also shows **when the audit last ran** and whether it ran in simulated
or live mode.

### Approval statuses

| Status | Meaning |
| --- | --- |
| `approved` | This version is approved for use. |
| `disapproved` | This version is explicitly disapproved (a reason is shown). |
| `This version not found` | The SWID is known, but this exact version isn't in SPOCC yet — it may need to be submitted for approval. |
| `No known swid` | The app has no `swid` configured, so it can't be looked up. Add its SWID (see below). |
| `SPOCC request failed` | The SPOCC API call failed (only possible in live mode). |

---

## How it works

The audit is powered by the **`@Enterprise-GIS/spocc-check`** npm package, which
audits npm-style dependencies declared in a `package.json`, keyed by a
per-dependency `swid`. The installers this fetcher ships (VS Code, AWS CLI, JDK,
etc.) are **not** npm packages, so the fetcher bridges the gap:

1. It reads the tracked state (`state/versions.json`) and collects every app
   that currently has a **Nexus delivery** and a known fetched version.
2. It builds an in-memory **synthetic `package.json`** where each app becomes a
   dependency (`name → fetched version`) plus a `swapids` entry
   (`name → swid`).
3. It calls `ExecuteSPOCCCheck([tempPackageJson], false, token, simulated)` and
   maps the results to one row per app.
4. It writes the results to **`packages/fetcher/state/spocc-audit.json`**, which
   the dashboard reads via `/api/status`.

Apps without a Nexus delivery (folder-only, detect-only, manual, or never
fetched) are **not** audited — the audit is specifically about "software in
Nexus."

### Simulated vs. live mode

> **Important:** The real SPOCC API (`spoccapi.apps.kubic.nga.mil`) is only
> reachable from within **SBU** or from **GitLab pipelines**. You cannot reach
> it from a normal workstation or from esri.tech.

Because of that, the audit defaults to **simulated mode**, which uses the
`spocc-check` package's built-in canned sample data — no token and no network
access required. This lets the feature run and demonstrate itself anywhere.

| Mode | When | Token | Data source |
| --- | --- | --- | --- |
| **Simulated** (default) | Local / anywhere | none | Canned sample data in `spocc-check` |
| **Live** | SBU or GitLab pipeline | `SPOCC_API_TOKEN` | The real SPOCC API |

Mode is controlled by the `SPOCC_SIMULATED` environment variable:

- `SPOCC_SIMULATED=true` (or unset) → simulated mode.
- `SPOCC_SIMULATED=false` → live mode (requires `SPOCC_API_TOKEN`).

---

## Setup

### 1. Install the spocc-check package (one-time)

The package lives in the private GitLab npm registry, so npm needs registry
config and an auth token.

1. Copy the npm config template and set your token:

   ```powershell
   Copy-Item .npmrc.example .npmrc
   setx NPM_TOKEN "<your-gitlab-token>"   # then reopen the shell
   ```

   `NPM_TOKEN` must be a GitLab personal/group/deploy token with at least the
   `read_package_registry` scope for the `Enterprise-GIS` group. `.npmrc` is
   gitignored so the token/TLS workaround never lands in git.

2. If `npm install` fails with `SELF_SIGNED_CERT_IN_CHAIN`, the GitLab instance
   uses an internal CA. Prefer trusting it:

   ```powershell
   setx NODE_EXTRA_CA_CERTS "C:\path\to\your-ca-chain.pem"
   ```

   As a last resort, uncomment `strict-ssl=false` in your local `.npmrc`
   (insecure — see `.npmrc.example`).

3. Install:

   ```powershell
   npm install --workspace @software-fetcher/fetcher
   ```

### 2. Assign a SWID to each app

SPOCC identifies a product by its **SWID**. Look up each app in SPOCC and record
its SWID in `packages/fetcher/config/software.json`, alongside the app's `id`
and `name`:

```json
{
  "id": "vscode",
  "name": "Visual Studio Code",
  "source": "direct",
  "nexusApp": "vscode",
  "url": "https://update.code.visualstudio.com/latest/win32-x64/stable",
  "assetName": "VSCodeSetup-x64.exe",
  "swid": "27701"
}
```

Apps without a `swid` show **"No known swid"** in the audit until one is added.

> **Demo SWIDs:** The repo ships a few apps (AWS CLI, VS Code, Google Chrome)
> mapped to the SWIDs present in `spocc-check`'s **simulated** data so the
> feature is demonstrable out of the box. These are labeled with a
> `_swidComment` and must be replaced with the app's real SPOCC SWID before you
> run against the live SPOCC API.

---

## Running the audit

The audit runs in two ways:

- **Automatically, daily.** It runs at the end of every fetch cycle, so the
  audit always reflects the versions currently in Nexus. No extra setup — it
  happens as part of the normal daily schedule.
- **On demand.** Open the **SPOCC Audit** page in the dashboard and click
  **Run audit now**. The button shows progress and updates the results and the
  "last audit" time when it finishes.

### Running against the live SPOCC API (SBU / GitLab)

In an environment that can reach SPOCC:

1. Make sure every app has its **real** SWID in `software.json` (not the demo
   SWIDs).
2. Generate a SPOCC API token at `https://spocc.nga.mil/ui/api-key` (must be
   done from within SBU).
3. Set the environment variables and run:

   ```
   SPOCC_SIMULATED=false
   SPOCC_API_TOKEN=<your-spocc-token>
   ```

   The next fetch cycle (or a manual **Run audit now**) will query the real
   SPOCC API and report authoritative approval statuses.

---

## API

The dashboard talks to these endpoints (served by `packages/fetcher/src/server.js`):

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/status` | GET | Includes a `spocc` block: `{ available, lastRunAt, simulated, note, apps[] }` and `counts.spocc`. |
| `/api/spocc/run` | POST | Trigger an audit. Returns `202` when started, `409` if one is already running. |
| `/api/spocc-status` | GET | `{ auditing, lastAudit: { startedAt, finishedAt, ok, summary } }`. |

Only one audit runs at a time; a trigger from the UI is rejected while a
scheduled cycle's audit is in progress (and vice-versa).

---

## Files

| Path | Role |
| --- | --- |
| `packages/fetcher/src/spocc-audit.js` | The audit module (build synthetic package.json, call spocc-check, persist results). |
| `packages/fetcher/config/software.json` | Per-app `swid` values. |
| `packages/fetcher/state/spocc-audit.json` | Last audit results (generated; gitignored). |
| `.npmrc` / `.npmrc.example` | npm registry config to install `@Enterprise-GIS/spocc-check`. |

---

## Troubleshooting

- **Everything shows "No known swid".** No `swid` values are set in
  `software.json`. Add them (see Setup step 2).
- **Everything shows "This version not found" in simulated mode.** Expected —
  the canned sample data only contains a few specific versions, which won't
  match your real installer versions. Real approved/disapproved statuses appear
  in **live** mode against the actual SPOCC API.
- **The audit shows no apps.** No software has a Nexus delivery yet. Run a fetch
  cycle with the Nexus destination enabled first.
- **`npm install` fails with `403 insufficient_granular_scope`.** Your
  `NPM_TOKEN` lacks package-registry read access to the spocc-check project;
  regenerate it with `read_package_registry` scope and group membership.
- **`npm install` fails with `SELF_SIGNED_CERT_IN_CHAIN`.** Trust the internal
  CA via `NODE_EXTRA_CA_CERTS`, or (last resort) set `strict-ssl=false` in your
  local `.npmrc`.
