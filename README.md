# Software Fetcher

A Node.js backend that detects the latest **stable** releases of configurable
software. For most apps it **downloads** the installer and delivers it to one or
more destinations (a local/UNC folder and/or a Nexus repository). For apps that
can't be auto-downloaded (licensed or bot-blocked) it runs in **detect-only**
mode — it still tells you a new version is out so you can grab it yourself.

Runs on a daily schedule (cron-style). Ships configured for 25+ applications
(Notepad++, Chrome, Firefox, Node.js, VS Code, Git, 7-Zip, the .NET runtimes,
AWS tooling, Adobe, Office, and more), and is easy to extend by editing one
config file.

## What it does

Each entry runs in one of two **modes**:

**Download mode** (default for `github`, `direct`, `json-feed`, `sourceforge`):
1. Resolve the latest **stable** version (pre-releases / betas / alphas ignored).
2. Compare against the last version fetched.
3. If newer, download the installer once and **deliver it to every configured
   destination** (folder, Nexus, or both).
4. Record version + timestamp; alert (desktop + log).

**Detect-only mode** (`scrape` sources and `manual` entries):
1. Resolve the latest version — **no download**.
2. Compare against the last detected version.
3. If newer, flag it as "update available — install it yourself" (in the
   status report and the desktop/log alert).

## Layout

This repo is an **npm workspaces monorepo** with two packages: `packages/fetcher`
(the backend that fetches software and exposes a JSON API) and `packages/frontend`
(the React + Calcite web UI). The root is a private package that holds no code of
its own. Run every command from the repo root (see [Usage](#usage)) — the root
scripts delegate to the packages.

```
CRON/                            <- monorepo root (private, npm workspaces)
  package.json                   <- workspaces: ["packages/fetcher", "packages/frontend"] + scripts
  packages/
    fetcher/                     <- the backend package (@software-fetcher/fetcher)
      package.json               <- app deps + scripts (node src/index.js ...)
      config/software.json       <- what to fetch, where to save, schedule
      src/
        index.js               <- entry point / CLI
        fetcher.js             <- orchestration (check -> fetch -> track -> alert)
        downloader.js          <- HTTPS download with redirect handling
        state.js               <- persisted version tracking
        logger.js              <- console + file logging (logs/fetcher.log)
        alerter.js             <- desktop notification + log alert
        emailer.js             <- SMTP run-summary email (nodemailer)
        server.js              <- JSON API server for the UI (--serve, port 8787)
        http.js                <- shared HTTPS helpers (getText/getJson/headInfo)
        template.js            <- ${version} template substitution + transforms
        sources/               <- where to find the latest version
          github.js            <- GitHub Releases "latest stable" resolver
          direct.js            <- stable/unversioned URL + change detection
          json-feed.js         <- version from a JSON API + templated URL
          scrape.js            <- version from an HTML page + templated URL
          sourceforge.js       <- SourceForge best_release.json resolver
          esri-patches.js      <- Esri patch feed (detect new ArcGIS patches)
        destinations/          <- where downloaded installers are delivered
          index.js             <- dispatcher (ships one file to all destinations)
          folder.js            <- copy to a local/UNC folder
          nexus.js             <- upload to a Nexus raw repository (HTTP PUT)
      scripts/register-task.ps1 <- registers the daily Windows Scheduled Task
      scripts/local-mailbox.js  <- local SMTP catcher for previewing emails
      logs/                    <- runtime logs (fetcher.log, last-report.txt)
      state/versions.json      <- tracked versions (created on first run)
      state/staging/           <- transient download staging (auto-cleaned)
      .env                     <- SMTP/Nexus/DOWNLOAD_DIR settings (gitignored)
    frontend/                    <- the web UI package (@software-fetcher/frontend)
      package.json               <- React + Vite + Calcite deps and scripts
      vite.config.js             <- dev server (5173) + /api proxy to the backend (8787)
      index.html                 <- HTML entry
      src/
        main.jsx               <- bootstraps React + Calcite components
        App.jsx                <- dashboard shell, pages, and run-check flow
        styles.css             <- theme (teal palette, Figtree font, light/dark)
        api/client.js          <- fetch client for /api/status, /api/run, /api/run-status
        navigation.js          <- sidebar nav + page metadata
```

Downloaded installers are delivered to whatever is listed in the
`destinations` array in `config/software.json`. **By default that's a single
`downloads/` folder inside the project**, so the tool works on any machine with
no edits. You can add a Nexus destination, more folders, or both — see
[Destinations](#destinations).

## Local development from a clone

Follow these steps to run the whole app locally after cloning. A fresh clone
does **not** include a `.npmrc` or any Nexus setup (both are intentionally
gitignored), so there are a couple of one-time setup steps.

### Prerequisites

- **Node.js 20+** and npm
- A **GitLab token** with the `read_package_registry` scope on the
  `Enterprise-GIS` group — required to install the private
  `@Enterprise-GIS/spocc-check` package used by the SPOCC audit
- **Docker** — only if you want to test the optional Nexus delivery path

### 1. Clone

```powershell
git clone git@gitlab.dso.xc.nga.mil:Enterprise-GIS/dev-ops/software-fetcher.git
cd software-fetcher
```

### 2. Configure npm for the private package

The repo ships a template but **not** a real `.npmrc` (it's gitignored so no
token lands in git). Copy it and provide the token via an environment variable:

```powershell
Copy-Item .npmrc.example .npmrc
setx NPM_TOKEN "<your-gitlab-token>"   # persistent; open a NEW terminal after
# or, for the current shell only:  $env:NPM_TOKEN = "<your-gitlab-token>"
```

The token stays out of `.npmrc` — npm reads it from `NPM_TOKEN`. If `npm install`
later fails with `SELF_SIGNED_CERT_IN_CHAIN` (the GitLab instance uses an
internal CA), uncomment `strict-ssl=false` in your local `.npmrc` (documented in
`.npmrc.example`), or trust the CA via `NODE_EXTRA_CA_CERTS`.

### 3. Install

```powershell
npm install
```

Installs both workspaces plus the private `spocc-check` package. If your npm
blocks install scripts, approve the UI bundler's (once):

```powershell
npm approve-scripts esbuild
```

> A `401`/`403` on `@Enterprise-GIS/spocc-check` means the token is missing or
> lacks `read_package_registry` scope / group access.

### 4. Run it (folder mode — simplest, no Nexus)

```powershell
npm run dev
```

Starts both the API (`127.0.0.1:8787`) and the React UI, together, via
`concurrently`. Open **http://localhost:5173**. Trigger a fetch cycle with the
**Run check now** button, or from a second terminal:

```powershell
npm run check
```

By default, installers are delivered to a local folder
(`packages/fetcher/downloads/`), and the **SPOCC Audit** page runs in
**simulated mode** — no SPOCC token or network needed (see
[SPOCC Audit](#spocc-dependency-audit) / [docs/SPOCC-AUDIT.md](docs/SPOCC-AUDIT.md)).
This is a complete, working app; Nexus is optional.

### 5. (Optional) Add a local Nexus delivery location

A fresh clone has no local Nexus. To test the Nexus upload path, retention/purge,
and the UI's Nexus **Location** links, run one locally:

```powershell
# a) Start Nexus (first boot ~2-4 min)
docker run -d --name nexus-fetcher-test -p 8081:8081 sonatype/nexus3:latest

# b) Get the initial admin password
docker exec nexus-fetcher-test cat /nexus-data/admin.password
```

Then in the Nexus UI (**http://localhost:8081**, log in as `admin`):

- accept the Community Edition EULA and set a new admin password
- create a **raw (hosted)** repository named **`software-installers`**
- (optional) set its deployment policy to **Allow redeploy** so re-runs overwrite

Enable the Nexus destination in `config/software.json` — set the `nexus`
destination `"enabled": true` (and optionally the `folder` one to `false` for
Nexus-only). **This is a local-only change — don't commit it**; the production
default is folder-on / nexus-off.

Set the credentials in your terminal, then run as usual:

```powershell
$env:NEXUS_URL = "http://localhost:8081"
$env:NEXUS_USERNAME = "admin"
$env:NEXUS_PASSWORD = "<your-nexus-password>"
npm run dev            # + `npm run check` in a second terminal with the same env
```

> Use `http://localhost:8081` when running the app **directly** (npm). It is
> `http://host.docker.internal:8081` only when the app itself runs inside a
> container.

**Where downloads land in Nexus** — the layout is `${prefix}/${app}/${version}/${file}`,
so each installer uploads to:

```
http://localhost:8081/repository/software-installers/software/<app>/<version>/<file>
```

For example `software/aws-cli/2026-09-22/AWSCLIV2_2026-09-22.msi`. Browse it from
the dashboard's **Auto-downloaded** page (the **Location** column links straight
to the Nexus browse view), or in Nexus under **Browse → software-installers →
software/<app>/<version>/**.

### Environment variables (local)

| Variable | When | Purpose |
| --- | --- | --- |
| `NPM_TOKEN` | always (install) | pull the private `@Enterprise-GIS/spocc-check` package |
| `NEXUS_URL` / `NEXUS_USERNAME` / `NEXUS_PASSWORD` | only for the Nexus path | upload destination credentials |
| `NEXUS2_URL` / `NEXUS2_USERNAME` / `NEXUS2_PASSWORD` | only for the optional second Nexus | second environment's base URL + credentials |
| `SPOCC_SIMULATED` | leave unset locally | defaults to the simulated audit (canned data) |
| `SPOCC_API_TOKEN` | only for a **live** audit (SBU/GitLab) | authenticates to the real SPOCC API |

### Clean up

```powershell
docker stop nexus-fetcher-test                      # if you started Nexus
git checkout packages/fetcher/config/software.json  # revert the local destination toggle
```

## Usage

Run a single check now (this is what the daily job runs):

```powershell
npm run check
# or, inside the package: node packages/fetcher/src/index.js --once
```

Show status (last fetched vs latest known, per software):

```powershell
npm run status
# or: node packages/fetcher/src/index.js --status
```

Open the web dashboard — a React + Calcite UI (in `packages/frontend`) that shows
all software, versions, and download links, and can trigger a check on demand:

```powershell
npm run dev
```

That single command starts both processes together (via `concurrently`): the
fetcher's API server on `127.0.0.1:8787` and the frontend dev server on
`http://localhost:5173`. You do **not** need to run `npm run ui` separately —
`npm run dev` already includes it. Just run `npm run dev` and browse to
**`http://localhost:5173`** (the dev server proxies `/api` to the API server
behind the scenes).

The dashboard has an **Overview** plus three sections — auto-downloaded software
(with last download time + version), detect-only software (with download links +
last detected time), and manual / can't-auto-download software. It reads live
from `config/software.json` and `state/versions.json` through the API. Times are
shown as relative ("2 days ago") with the exact local timestamp on hover, and it
supports a light/dark theme toggle.

A **Run check now** button triggers a fetch cycle on demand (the same work the
daily task does); it disables while running, shows the result, and reloads the
data. Only one run happens at a time.

To build the UI for production and preview the static bundle:

```powershell
npm run build:ui
npm run preview --workspace @software-fetcher/frontend
```

If you want **only** the API server and not the React UI (for scripting against
the JSON), run `npm run ui` on its own instead of `npm run dev` — it serves
`http://127.0.0.1:8787/api/status`. Don't run it alongside `npm run dev`, which
already starts the API server (you'd get a port-in-use error).

Run as a long-lived daemon that self-schedules daily (keeps a process alive):

```powershell
npm run daemon
# or: node packages/fetcher/src/index.js --daemon
```



## Docker

The whole app runs as a **single container**: the backend serves the built
React UI **and** the JSON API on one port (8787) **and** runs the daily
scheduler in the same process. No separate frontend server or dev proxy is
needed in production.

> **Building the image?** The base image is pulled from **Harbor** and the build
> installs the private `@Enterprise-GIS/spocc-check` package, so a build needs a
> Harbor host + an npm token (and BuildKit). In CI this is fully automated by the
> shared pipeline, which builds and publishes the image to Harbor. See
> **[docs/CONTAINER-BUILD.md](docs/CONTAINER-BUILD.md)** for the full build/publish
> setup, required CI/CD variables, and local-build commands.

### Quick start (compose)

```powershell
# Local build needs HARBOR_HOST + NPM_TOKEN set and BuildKit enabled; most users
# run a prebuilt image from Harbor instead (see docs/CONTAINER-BUILD.md).
$env:DOCKER_BUILDKIT = "1"
docker compose up -d --build     # build the image and start the container
docker compose logs -f           # watch the scheduler run its fetch cycles
```

Then open the dashboard at **http://localhost:8787**. Stop with
`docker compose down` (the named volumes keep your data).

### Or plain docker

```powershell
# BuildKit + Harbor base image + npm token (read_package_registry scope).
$env:DOCKER_BUILDKIT = "1"
$env:NPM_TOKEN = "<your-gitlab-token>"
docker build `
  --build-arg REGISTRY_HOST=<harbor-host> `
  --secret id=npm_token,env=NPM_TOKEN `
  -t software-fetcher .
docker run -d -p 8787:8787 `
  -v sf-state:/app/packages/fetcher/state `
  -v sf-downloads:/app/packages/fetcher/downloads `
  -v sf-logs:/app/packages/fetcher/logs `
  --name software-fetcher software-fetcher
```

### What the container does

- Serves the dashboard + API at `http://localhost:8787` (UI at `/`, API at `/api/*`).
- Runs a fetch cycle **on startup**, then daily on the configured schedule.
- Writes downloaded installers, tracked-version state, and logs to the mounted
  volumes so they **persist across restarts and image rebuilds**.

### Configuration (environment variables)

Everything is configured via env vars (add them under `environment:` in
`docker-compose.yml`, or `-e KEY=value` with `docker run`). No secrets are baked
into the image.

| Variable | Purpose |
| --- | --- |
| `PORT` | Port to serve on (default `8787`). |
| `HOST` | Bind address (default `0.0.0.0` in the image, so it's reachable). |
| `SCHEDULE` | Cron expression for the daily fetch; overrides `config/software.json` (default `0 9 * * *`). |
| `DOWNLOAD_DIR` | Override the download folder (defaults to the mounted `downloads` volume). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM` | Email the run summary (see [Email summary](#email-summary)). |
| `NEXUS_URL`, `NEXUS_USERNAME`, `NEXUS_PASSWORD` | Publish installers to **your** Nexus (also enable the `nexus` destination in `config/software.json`). |
| `NEXUS2_URL`, `NEXUS2_USERNAME`, `NEXUS2_PASSWORD` | Publish to an optional **second** Nexus (also enable the `nexus-env2` destination). Deliveries and uploads fan out to every enabled environment. |

To change **which software** is tracked or the **destinations**, edit
`packages/fetcher/config/software.json` and rebuild (`docker compose up -d --build`),
or mount your own config over `/app/packages/fetcher/config/software.json`.

> Note: desktop notifications (`node-notifier`) are a no-op in a container —
> alerts still go to the logs and, if SMTP is configured, email.

## Daily schedule (the "cron job")

There are two ways to run it once a day:

### Option A — Windows Task Scheduler (recommended)

This fires daily even when no process is running. Registers a task that runs
`node src/index.js --once` (the script self-locates the package root):

```powershell
cd path\to\CRON
.\packages\fetcher\scripts\register-task.ps1               # default 9:00 AM daily
.\packages\fetcher\scripts\register-task.ps1 -Time "07:30" # custom time
```

Run it immediately to test:

```powershell
Start-ScheduledTask -TaskName "SoftwareFetcherDaily"
```

Remove it:

```powershell
Unregister-ScheduledTask -TaskName "SoftwareFetcherDaily" -Confirm:$false
```

### Option B — built-in scheduler (node-cron)

Keep the daemon running; it uses the `schedule` cron expression from the config:

```powershell
npm run daemon
```

The default schedule is `0 9 * * *` (09:00 every day).

## Configuration

Edit `config/software.json`. Top-level shape:

```json
{
  "schedule": "0 9 * * *",
  "destinations": [
    { "type": "folder", "enabled": true, "path": "", "envOverride": true },
    { "type": "nexus", "enabled": false, "repo": "software-installers", "prefix": "software" }
  ],
  "software": [
    {
      "id": "notepad++",
      "name": "Notepad++",
      "enabled": true,
      "source": "github",
      "repo": "notepad-plus-plus/notepad-plus-plus",
      "assetPattern": "^npp\\..*Installer\\.x64\\.exe$"
    }
  ]
}
```

Top-level keys:

| Field          | Meaning                                                             |
| -------------- | ------------------------------------------------------------------- |
| `schedule`     | Cron expression for daemon mode (default `0 9 * * *`).              |
| `destinations` | Where downloaded installers go. See [Destinations](#destinations). Omit for a single default `downloads/` folder. |
| `software`     | The list of applications to track.                                  |

Per-software keys:

| Field          | Meaning                                                             |
| -------------- | ------------------------------------------------------------------- |
| `id`           | Unique key used for version tracking (also the Nexus `app` folder). |
| `name`         | Human-readable name (used in logs/alerts).                          |
| `enabled`      | Set `false` to skip an entry (manual/detect entries still detect).  |
| `source`       | `github`, `direct`, `json-feed`, `scrape`, `sourceforge`, `esri-patches`, or `manual`. |
| `mode`         | Optional override: `"download"` or `"detect"`. Defaults per source (see [Modes](#modes)). |
| `note`         | Free text shown in status (e.g. why an item is manual).             |
| `nexusApp`     | Folder name used under the download dir / Nexus prefix (defaults to `id`). |
| `uploadSubfolders` | Optional list of allowed subfolders for dashboard hand-uploads (`<app>/<version>/<subfolder>/`); required when set. |
| `versionSeparator` | Separator used when appending the version to filenames (default `_`). |
| `versionConstraint` | Pin to a major/minor line (latest patch within it). See [Pinning to a major version line](#pinning-to-a-major-version-line). |

Fields beyond these depend on the `source` — see [Source types](#source-types).

### Pinning to a major version line

By default an entry tracks the newest version a source offers. To instead track
the **latest patch within a specific major (or major.minor) line** — e.g. Tomcat
9.0.x rather than the newest Tomcat, or Node 20.x rather than the newest LTS —
add a `versionConstraint`:

```json
{ "versionConstraint": { "major": 9 } }
{ "versionConstraint": { "minor": "10.1" } }
{ "versionConstraint": { "prefix": "1.8" } }
{ "versionConstraint": { "regex": "^20\\." } }
```

Keys are AND-combined and a leading `v` is ignored. The constraint filters the
candidate versions **before** the newest is chosen, so you always get the latest
release on that line and never drift onto a newer major. It applies to:

- **`github`** with `selectLatest: "max-semver"` (filters the release list)
- **`scrape`** with `pickMax: true` (filters the matched versions)
- **`json-feed`** — either at the top level, or inside `findLatest` as
  `findLatest.versionConstraint` (filters array candidates by their
  `versionField`)

Some feeds are already scoped to one line and need no constraint — e.g. the
Adoptium `feature_releases/{major}` endpoint and Tomcat's per-major download
page each only expose their own major line.

### Versioned filenames

The resolved version is **always** inserted into the delivered filename, before
the extension:

```
AmazonSSMAgentSetup.exe   ->   AmazonSSMAgentSetup_1.2.3.exe
```

Details:
- If the filename **already contains** the version it's left unchanged (so
  `Firefox-Setup-156.0.exe` and `Git-2.55.0.5-64-bit.exe` stay as-is). In
  practice this only adds a suffix to version-less installers like
  `AmazonSSMAgentSetup.exe`, `AWSCLIV2.msi`, or `VSCodeSetup-x64.exe`.
- Multi-part extensions like `.tar.gz` are preserved; illegal filename
  characters are replaced with `-`.
- Change the separator per entry with `"versionSeparator": "-"` (default `_`).
- **Caveat for `direct` sources:** a `direct` entry **with** a
  [`versionSource`](#real-version-numbers--the-optional-versionsource-overlay)
  gets a real semver in the filename (e.g. `AWSCLIV2_2.37.9.msi`). Only a
  `direct` entry **without** a version feed falls back to the server's
  `Last-Modified` date, so the appended value looks like
  `vc_redist_2026-08-28.x64.exe` — still unique per change, just not a semver.
- Previous files are not deleted — each version is kept alongside the others.

## Modes

Every entry resolves to one of two modes:

- **`download`** — resolve the version, download the installer, deliver to all
  destinations. Default for `github`, `direct`, `json-feed`, `sourceforge`.
- **`detect`** — resolve the version only and report if it changed; never
  downloads. Default for `scrape` sources and all `manual` entries.

You can force either with `"mode": "download"` or `"mode": "detect"` on an entry.
(For example, to make a `scrape` item download again, add `"mode": "download"`
plus its `downloadUrl`/`assetName`.)

## Destinations

The `destinations` array says where a downloaded installer is delivered. The
same file is shipped to **every** enabled destination, so you can keep a local
copy *and* publish to Nexus in one run. If `destinations` is omitted, it
defaults to a single local folder.

### `folder`

```json
{ "type": "folder", "enabled": true, "path": "", "envOverride": true }
```

`path` is portable and resolved as:

| `path` value             | Resolves to                                          |
| ------------------------ | ---------------------------------------------------- |
| `""` (empty)             | `<project>/downloads` (the default)                  |
| `"downloads/installers"` | relative to the project root                         |
| `"${cwd}/installers"`    | `${cwd}` = the project root                          |
| `"~"` or `"~/Downloads"` | the current user's home directory (any OS)           |
| `"D:\\Installers"` or `"\\\\server\\share"` | an absolute / UNC path, used as-is |

When `envOverride` is `true`, the `DOWNLOAD_DIR` environment variable overrides
`path` at runtime. The folder is created automatically if missing. Add more than
one `folder` entry to copy to multiple locations.

### `nexus`

Uploads to a **Nexus raw (hosted) repository** with an HTTP `PUT`.

```json
{ "type": "nexus", "enabled": true,
  "repo": "software-installers", "prefix": "software",
  "layout": "${prefix}/${app}/${version}/${file}" }
```

The object path defaults to `software/<app>/<version>/<file>`, e.g.:

```
https://<nexus>/repository/software-installers/software/notepad++/8.9.8/npp.8.9.8.Installer.x64.exe
```

- `repo` — the raw hosted repository name (required)
- `prefix` — top-level folder inside the repo (default `software`)
- `layout` — path template; vars: `${prefix}` `${app}` (the entry `id`)
  `${version}` `${file}` (the asset filename)
- `label` — optional display name for the destination (defaults to
  `nexus:<repo>`); used to tell environments apart in logs and the Upload page
- `urlEnv` / `usernameEnv` / `passwordEnv` — optional names of the env vars this
  destination reads for its base URL and credentials

Base URL and credentials come from **environment variables** so no secrets live
in the repo:

| Env var          | Purpose                                             |
| ---------------- | --------------------------------------------------- |
| `NEXUS_URL`      | Base URL, e.g. `https://nexus.example.com`          |
| `NEXUS_USERNAME` | Repo user with write access                         |
| `NEXUS_PASSWORD` | Password or token                                   |
| `NEXUS2_URL`      | Base URL for the optional second environment       |
| `NEXUS2_USERNAME` | Second environment's repo user                     |
| `NEXUS2_PASSWORD` | Second environment's password or token             |

Each destination resolves its base URL and credentials through its own
`urlEnv`/`usernameEnv`/`passwordEnv` names, **falling back to the global
`NEXUS_URL`/`NEXUS_USERNAME`/`NEXUS_PASSWORD`** when a name is unset or its value
is empty. A destination with no `*Env` fields therefore behaves exactly as
before (global vars, then `baseUrl`).

Set up on the Nexus side: create a **raw (hosted)** repository (e.g.
`software-installers`) and a user/role with create/update on it. Then set
`enabled: true` on the destination and export the three env vars. A successful
upload returns HTTP 201; the status report shows the resulting URLs. When the
Nexus destination succeeds, the dashboard's **Location** column links straight
to the Nexus browse folder for each app (instead of the local folder path).

**Two Nexus environments.** You can enable more than one `nexus` destination at
once; every enabled installer delivery **and** every dashboard upload fans out
to each one independently (a failure to one environment does not stop the
others). Each destination reads its **own** URL and credentials via the env-var
names in its `urlEnv`/`usernameEnv`/`passwordEnv` fields, so the two
environments can live on different servers with different logins.

##### Setting up a second Nexus delivery destination (step by step)

The shipped `config/software.json` already contains a second, **disabled**
`nexus` destination labelled `nexus-env2` that reads `NEXUS2_URL`,
`NEXUS2_USERNAME`, and `NEXUS2_PASSWORD`. To deliver to two environments:

1. **Prepare the second Nexus.** On the second server, create a **raw (hosted)**
   repository and a user/role with create/update permission on it (same as the
   first environment). Note its base URL and repository name.

2. **Enable and point the second destination.** In `config/software.json`, find
   the `nexus-env2` destination in the `destinations` array and set:
   - `"enabled": true`
   - `"repo"` to the second environment's repository name
   - (optional) adjust its `prefix`/`layout` if you want a different object path
   Leave its `urlEnv`/`usernameEnv`/`passwordEnv` as the `NEXUS2_*` names (or
   change them to whatever env-var names you prefer).

   ```json
   {
     "type": "nexus",
     "enabled": true,
     "label": "nexus-env2",
     "repo": "your-second-repo",
     "prefix": "software",
     "layout": "${prefix}/${app}/${version}/${file}",
     "urlEnv": "NEXUS2_URL",
     "usernameEnv": "NEXUS2_USERNAME",
     "passwordEnv": "NEXUS2_PASSWORD"
   }
   ```

   Keep the first `nexus` destination enabled too (it reads `NEXUS_URL` /
   `NEXUS_USERNAME` / `NEXUS_PASSWORD` by default). Both being enabled is what
   makes delivery fan out to both.

3. **Export both credential sets.** Each environment gets its own three vars:

   ```powershell
   # Environment 1 (existing)
   $env:NEXUS_URL  = "https://nexus1.example.com"
   $env:NEXUS_USERNAME = "deployer1"
   $env:NEXUS_PASSWORD = "<token-or-password-1>"
   # Environment 2 (new)
   $env:NEXUS2_URL = "https://nexus2.example.com"
   $env:NEXUS2_USERNAME = "deployer2"
   $env:NEXUS2_PASSWORD = "<token-or-password-2>"
   ```

   In Docker, add the `NEXUS2_*` vars under `environment:` in
   `docker-compose.yml` (or `-e KEY=value` with `docker run`), alongside the
   `NEXUS_*` vars.

4. **Verify.** Run a fetch cycle (`npm run check`) or a dashboard drag-and-drop
   upload. Each delivered file now logs **two** lines — one per environment,
   each tagged with its destination label and target URL, e.g.:

   ```
   Delivered AWSCLIV2_2.38.5.msi -> [nexus:<repo1>] https://nexus1.example.com/repository/<repo1>/software/aws-cli/2.38.5/AWSCLIV2_2.38.5.msi
   Delivered AWSCLIV2_2.38.5.msi -> [nexus-env2]    https://nexus2.example.com/repository/your-second-repo/software/aws-cli/2.38.5/AWSCLIV2_2.38.5.msi
   ```

   On the dashboard Upload page, each file shows a per-environment result chip.

> **Notes.** A destination with no `*Env` fields falls back to the global
> `NEXUS_URL`/`NEXUS_USERNAME`/`NEXUS_PASSWORD`, so an existing single-Nexus
> setup behaves exactly as before. If one environment is unreachable or its
> credentials are missing, the other still receives the upload — per-environment
> success and failure are reported independently. To go back to one
> environment, set the second destination's `"enabled": false`.

#### Test it locally with a Nexus container (optional)

In production you point the fetcher at **your own** Nexus (set `NEXUS_URL` /
`NEXUS_USERNAME` / `NEXUS_PASSWORD` and flip the destination to
`"enabled": true`). If you just want to exercise the upload path locally first,
you can run a throwaway Nexus 3 in Docker. This local test tooling is **not part
of the shipped repo** — it's purely for local verification:

```powershell
# 1. Start a local Nexus (first boot takes ~2-4 min)
docker run -d --name nexus-test -p 8081:8081 -v nexus-data:/nexus-data sonatype/nexus3:latest

# 2. Read the initial admin password
docker exec nexus-test cat /nexus-data/admin.password

# 3. In the Nexus UI (http://localhost:8081, log in as admin):
#    - accept the Community Edition EULA when prompted
#    - create a raw (hosted) repository named "software-installers"
#    - (optional) set its deployment policy to "Allow redeploy" so re-runs overwrite

# 4. Put the creds in packages/fetcher/.env, set the nexus destination
#    "enabled": true in config/software.json, then:
npm run check
```

The layout ships as `${prefix}/${app}/${version}/${file}`, so uploads land at
`…/repository/software-installers/software/<app>/<version>/<file>`. Browse them
at `http://localhost:8081`, or open the dashboard (`npm run dev`) to see the
Nexus links in the Location column. Tear down with
`docker rm -f nexus-test` (add `docker volume rm nexus-data` to wipe the data).
Note: a **fresh** Nexus CE blocks uploads with HTTP 403 until its EULA is
accepted.

#### Upload installers by hand (drag-and-drop)

Some products can't be auto-downloaded — they're licensed, login-gated, or
bot-blocked (e.g. Adobe Acrobat, Citrix, FileZilla). For those, the dashboard
has an **Upload to Nexus** page where you drop installers you obtained manually
and file them into Nexus under the same
`software/<app>/<version>/[<subfolder>/]<file>` layout (the same version-folder
shape the automated fetcher uses), so everything lives in one place.

**Prerequisites:** Nexus must be configured and reachable — set `NEXUS_URL`,
`NEXUS_USERNAME`, and `NEXUS_PASSWORD` and enable the `nexus` destination in
`config/software.json`. If Nexus isn't configured, the page shows a notice and
the dropzone is disabled (there's nowhere to upload to).

When more than one `nexus` destination is enabled (see **Two Nexus
environments** above), a hand-upload fans out to **every** enabled environment
and the page reports the per-environment result (uploaded / already exists /
failed) for each one; a failure to one environment does not block the others.

**Steps:**

1. Start the dashboard with `npm run dev` and open **http://localhost:5173**
   (or the container at **http://localhost:8787**). Go to the **Upload to
   Nexus** page.
2. **Add files** — drag one or more installers onto the dropzone, or click it to
   browse. Allowed types: `.exe, .msi, .msp, .dmg, .pkg, .tar, .tar.gz, .tgz,
   .zip`. Anything else is rejected with a message (the server enforces this,
   not just the UI).
3. **Pick a destination app** for each file from the dropdown. This is the app
   folder the file lands under in Nexus (`software/<app>/…`); the list is every
   entry in `config/software.json`.
   Then confirm the **Version** (required, pre-filled from the filename, e.g.
   `Git-2.56.0-64-bit.exe` → `2.56.0`; letters, digits, `.` `_` `+` `-`, max 64)
   and, for apps that define subfolders, pick a **Subfolder**. Upload and
   Upload all stay disabled until app, version (and subfolder) are set. A hint
   under the row shows the target path, e.g. `software/esri/12.1/patches/`.
4. **Upload** — click **Upload** on a single row, or **Upload all** to process
   the whole list (it shows an `n/n` progress counter). Each row shows its
   status: Pending, Uploading, Uploaded (links to the Nexus location), Already
   in Nexus, or Failed (with the reason).
5. **Duplicates** — before uploading, the page checks whether the file already
   exists in Nexus and marks it **Already in Nexus** instead of re-uploading. To
   replace an existing file, turn on **Overwrite existing** first.

Uploaded files land at `${prefix}/${app}/${version}/[${subfolder}/]${file}`: simple
apps (GIMP, Git) use just the version folder, while complex ones (Esri) go one
level deeper, e.g. `software/esri/12.1/patches/<file>` (matching
`sync-esri-patches-to-nexus.sh`). They appear in the dashboard's **Location** links and are audited
by SPOCC alongside everything else. Large installers stream straight through to
Nexus, so multi-hundred-MB files are fine.

`uploadSubfolders` is an optional per-entry list. When set, the subfolder is
required and validated server-side against that list; when absent, no subfolder
is allowed. Retention is disabled for the Esri folder so hand-uploaded versions
aren't purged:

```json
{ "id": "esri-patches", "nexusApp": "esri",
  "uploadSubfolders": ["server", "portal", "patches", "license"],
  "retention": { "enabled": false } }
```

#### Retention / cleanup (purging old versions)

Because each new version is uploaded under its own `…/<app>/<version>/…`
folder, old installers accumulate in Nexus over time. An optional `retention`
block on the `nexus` destination cleans them up:

```json
{ "type": "nexus", "enabled": true, "repo": "software-installers",
  "prefix": "software", "layout": "${prefix}/${app}/${version}/${file}",
  "retention": {
    "enabled": false,
    "purgeAfter": "1 month",
    "keepMinimum": 1,
    "dryRun": false
  } }
```

| Field         | Meaning                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `enabled`     | Master switch. **Off by default** — retention deletes data, so opt in.  |
| `purgeAfter`  | Age threshold. Accepts `"1 month"`, `"30 days"`, `"6 weeks"`, `"90d"`, `"2y"`, etc. A bare number means days. |
| `keepMinimum` | Always keep this many newest versions per app, regardless of age (default `1`). |
| `dryRun`      | When `true`, log what *would* be deleted without deleting anything.     |

> **3-month default:** if a `retention` block is enabled but `purgeAfter` is
> omitted or empty, the effective threshold is **`"3 months"`**. An explicit
> `purgeAfter` always wins; `keepMinimum` still defaults to `1`.

**How it decides what to delete** (the safe part): for each app it sorts that
app's versions newest-first (by semantic version, falling back to upload time),
always keeps the newest `keepMinimum`, and then deletes only the remaining
versions that are older than `purgeAfter`. So the **current installer is never
purged for age alone** — only genuinely superseded, aged-out versions go. Set
`keepMinimum: 3` to keep a few recent versions for rollback.

**Per-package override rules.** Any software entry MAY carry its own
`retention` block that supersedes the destination default **for that app only**
— so a twice-a-year package can be kept longer while a daily-release package is
pruned harder:

```json
"software": [
  { "id": "firefox", "nexusApp": "firefox",
    "retention": { "purgeAfter": "2 weeks", "keepMinimum": 2 } },
  { "id": "citrix-vad-7-ltsr",
    "retention": { "purgeAfter": "18 months", "keepMinimum": 4 } },
  { "id": "some-pinned-tool", "retention": { "enabled": false } }
]
```

- `purgeAfter` / `keepMinimum` — per-app age threshold / minimum kept.
- `retention.enabled: false` — **exclude this app from purging entirely** (its
  versions are never deleted).
- **Resolution order, most specific wins:** `entry.retention.<field>` →
  destination `retention.<field>` → built-in default (`purgeAfter` = 3 months,
  `keepMinimum` = 1). Each field resolves independently. The entry is matched to
  its Nexus app folder by `nexusApp` (falling back to `id`).
- The per-app summary logged by a purge indicates, per app, whether the
  **DEFAULT** (destination/built-in) or a per-package **OVERRIDE** applied.

**When it runs:**

- Automatically at the end of every fetch cycle (`npm run check` / the daily
  task) when `retention.enabled` is `true`.
- On its **own independent schedule** in daemon / container mode: a second
  `node-cron` job dedicated to retention, separate from the daily fetch. Its
  schedule comes from `PURGE_SCHEDULE` (env) → top-level `purgeSchedule` (config)
  → default **`"0 3 * * *"`** (03:00 daily, offset from the 09:00 fetch). It only
  ever purges — it never fetches or downloads. An **invalid** purge schedule is
  logged and the purge job is **skipped without taking down the fetch scheduler**
  or exiting the process.

  ```json
  { "schedule": "0 9 * * *", "purgeSchedule": "0 3 * * *" }
  ```

  On hosts that use Windows Task Scheduler instead of the daemon, register
  `npm run purge` as a separate scheduled task to get the same cadence.
- On demand, without fetching:

  ```powershell
  npm run purge         # apply the policy now
  npm run purge:dry     # preview only — logs what would be deleted, deletes nothing
  ```

Retention only touches the configured Nexus `repo`/`prefix`, uses the same
`NEXUS_*` credentials as uploads, and reports how many it scanned, deleted, and
kept. Folder destinations are unaffected — they keep every version by design.

#### How to use the purge feature (step by step)

Retention is **destructive and off by default**. The recommended path is to
preview first, then enable, then (optionally) schedule it.

**1. Make sure Nexus is configured.** Purge acts only on the Nexus destination,
so you need `NEXUS_URL`, `NEXUS_USERNAME`, and `NEXUS_PASSWORD` set and the
`nexus` destination present in `config/software.json`. (Folder destinations are
never purged.)

**2. Set your policy.** On the `nexus` destination's `retention` block, choose
how long to keep old versions and how many newest to always keep:

```json
"retention": { "enabled": false, "purgeAfter": "3 months", "keepMinimum": 1, "dryRun": false }
```

Leave `enabled: false` for now — step 3 can still preview without it. (If you
omit `purgeAfter`, the default is `"3 months"`.)

**3. Preview what would be deleted (safe — deletes nothing):**

```powershell
npm run purge:dry
```

This runs the policy on demand and logs every version it *would* delete, per
app, plus a summary of scanned / would-delete / kept counts. On-demand runs work
even while `enabled` is `false` — the command itself is the opt-in. Read the
output and confirm it's only removing versions you expect to lose.

**4. Tune per package (optional).** If the preview shows an app you want to keep
longer or prune harder, add a `retention` block to that software entry — it
overrides the destination default for that app only:

```json
{ "id": "firefox", "retention": { "purgeAfter": "2 weeks", "keepMinimum": 2 } }
{ "id": "citrix-vad-7-ltsr", "retention": { "purgeAfter": "18 months", "keepMinimum": 4 } }
{ "id": "some-pinned-tool", "retention": { "enabled": false } }
```

Re-run `npm run purge:dry` and check the per-app summary — it marks each app as
**DEFAULT** or **OVERRIDE** so you can confirm the right rule applied.

**5. Purge for real** once the dry run looks correct:

```powershell
npm run purge
```

**6. Make it automatic (optional).** Two ways, pick one:

- **Enable in-cycle:** set `retention.enabled: true` on the nexus destination.
  Retention then runs at the end of every fetch cycle (`npm run check` / the
  daily task).
- **Run on its own schedule:** in daemon/container mode, set a top-level
  `purgeSchedule` (or the `PURGE_SCHEDULE` env var); the purge runs as its own
  cron job, separate from the fetch (default `"0 3 * * *"`, 03:00 daily). On
  Windows Task Scheduler hosts, register `npm run purge` as a second scheduled
  task instead.

> **Safety recap:** the newest `keepMinimum` versions of each app are always
> kept regardless of age, so the current installer is never purged for age
> alone. Start with `npm run purge:dry`, and set `keepMinimum: 3` (or higher) if
> you want a few recent versions kept for rollback.

## Source types

Each software entry declares a `source`. Adding new software is usually just a
new config entry — no code changes. The five fetchable sources plus `manual`:

### `github`

By default, uses GitHub's `/releases/latest` endpoint (the release the
maintainer marked "Latest"; excludes pre-releases and drafts).

```json
{ "id": "git", "name": "Git", "enabled": true, "source": "github",
  "repo": "git-for-windows/git", "selectLatest": "max-semver",
  "assetPattern": "Git-.*-64-bit\\.exe$" }
```

- `repo` — `owner/name`
- `assetPattern` — regex to pick the installer asset from the release
- `selectLatest` — how to choose the release:
  - `"github-latest"` (default) — trust GitHub's "Latest" designation (1 API call)
  - `"max-semver"` — list all releases and pick the **highest** version, so a
    maintainer mismarking "Latest" (e.g. patching an old line) can't hand back an
    older version. Costs one extra API call; pre-releases/drafts still excluded.
- `versionConstraint` — with `"max-semver"`, pin to a major/minor line (latest
  patch within it). See [Pinning to a major version line](#pinning-to-a-major-version-line).

Regardless of this setting, the fetcher never downgrades (see
[Notes](#notes)) — it won't replace a newer fetched version with an older one.

### `direct`

A stable, usually **unversioned** download URL (e.g. `aka.ms/...`, enterprise
MSIs). Since there's no version number, change detection uses a fingerprint
built from the server's `ETag` / `Last-Modified` / `Content-Length`. A new
download happens only when that fingerprint changes.

```json
{ "id": "vscode", "name": "Visual Studio Code", "enabled": true,
  "source": "direct", "url": "https://update.code.visualstudio.com/latest/win32-x64/stable",
  "assetName": "VSCodeSetup-x64.exe" }
```

- `url` — the stable download URL
- `assetName` — filename to save as (defaults to the URL basename); the version
  is appended automatically (see [Versioned filenames](#versioned-filenames))

#### Real version numbers — the optional `versionSource` overlay

By default a `direct` entry has no real version, so its tracked "version" is the
server's `Last-Modified` date (e.g. `2026-09-17`). A `direct` entry MAY add an
optional **`versionSource`** block to resolve the real product version (e.g. AWS
CLI `2.37.9`) from a separate feed, while still downloading from its fixed `url`.
When present, the resolved version is used everywhere the version is shown or
stored — dashboard, `--status`, email, the delivered filename (so you get
`AWSCLIV2_2.37.9.msi` instead of `AWSCLIV2_2026-09-17.msi`), the Nexus path, and
state.

`versionSource` is an **additive overlay** that reuses an existing resolver type
and that resolver's own option shape — no new fields or HTTP code:

- `"source": "scrape"` — `versionUrl` + `versionRegex` (+ optional
  `versionRegexFlags`, default `"i"`; use `"im"` for line-anchored `^...$`
  patterns).
- `"source": "github"` — `repo` + `selectLatest` (e.g. `"max-semver"`). Works
  even for repos that tag releases but host the installer off GitHub (only the
  version is read).
- `"source": "json-feed"` — `versionUrl` + `versionField`, or `findLatest`
  (`arrayPath` / `pick` / `versionField`) when the version lives in an array.

```json
{
  "id": "aws-cli-v2", "name": "AWS CLI v2", "enabled": true, "source": "direct",
  "url": "https://awscli.amazonaws.com/AWSCLIV2.msi", "assetName": "AWSCLIV2.msi",
  "versionSource": {
    "source": "scrape",
    "versionUrl": "https://raw.githubusercontent.com/aws/aws-cli/v2/CHANGELOG.rst",
    "versionRegex": "^(\\d+\\.\\d+\\.\\d+)\\s*$",
    "versionRegexFlags": "im"
  }
}
```

Behaviour notes:

- **Change detection stays fingerprint-driven.** The `ETag` / `Last-Modified` /
  `Content-Length` fingerprint still decides when a new download happens — the
  resolved version only *labels* the result. A download is triggered when the
  fingerprint changes, regardless of what the version string says (and never
  because the version string changed).
- **Never-downgrade.** The resolved version goes through the same semver
  never-downgrade guard (see [Notes](#notes)), so a stale feed returning an older
  number (e.g. `2.37.8` after `2.37.9`) can't relabel a newer fetched version.
- **Date fallback.** When no `versionSource` is set — or when the feed is
  unreachable or returns nothing usable — the entry falls back to the
  `Last-Modified` date and logs a warning; it never fails because of a bad feed.
  The two VC++ Redistributables (`vcredist-x64` / `vcredist-x86`) intentionally
  have **no** `versionSource` (no stable per-redist version feed exists), so they
  keep the date fallback.

### `json-feed`

Reads a JSON document, extracts a version, and builds the download URL from a
template.

```json
{ "id": "firefox", "name": "Mozilla Firefox", "enabled": true,
  "source": "json-feed",
  "versionUrl": "https://product-details.mozilla.org/1.0/firefox_versions.json",
  "versionField": "LATEST_FIREFOX_VERSION",
  "downloadUrl": "https://download.mozilla.org/?product=firefox-${version}-ssl&os=win64&lang=en-US",
  "assetName": "Firefox-Setup-${version}.exe" }
```

- `versionUrl` — JSON document URL
- `versionField` — dot-path to the version (e.g. `releases.0.version`), or
- `findLatest` — pick from an array: `{ arrayPath, where, pick, versionField }`
  (`where` values may be a literal, `"__truthy__"`, or `"__falsy__"`; `pick` is
  `"first"` or `"max-semver"`). Use **`"max-semver"`** to get the true latest by
  semantic version rather than trusting the feed's order — this is what stops a
  downgrade when a vendor publishes an older line's point release after a newer
  one (e.g. Node v24.2 then v23.5). `findLatest` also accepts its own
  `versionConstraint` (see [Pinning to a major version line](#pinning-to-a-major-version-line)).
- `assetUrlField` — dot-path to a ready-made download URL **inside the feed**
  (or inside the `findLatest`-selected element). Use this instead of a
  `downloadUrl` template when the feed already publishes the installer link —
  e.g. the Adoptium (Temurin) API exposes it at `binaries.0.installer.link`.
- `downloadUrl` / `assetName` — templates (see [template variables](#template-variables))

Example — Eclipse Temurin JDK 21, pinned to the Java 21 line, taking the
installer URL straight from the API response:

```json
{ "id": "temurin-jdk-21", "name": "Java SE Development Kit 21", "enabled": true,
  "source": "json-feed",
  "versionUrl": "https://api.adoptium.net/v3/assets/feature_releases/21/ga?architecture=x64&image_type=jdk&os=windows&vendor=eclipse&page_size=1",
  "findLatest": { "arrayPath": "", "pick": "first", "versionField": "version_data.semver" },
  "assetUrlField": "binaries.0.installer.link" }
```

### `scrape`

Extracts a version from an HTML/text page with a regex, then templates the URL.
The most fragile source (page layout can change), so it's a last resort.

```json
{ "id": "pgadmin4", "name": "pgAdmin 4", "enabled": true, "source": "scrape",
  "versionUrl": "https://ftp.postgresql.org/pub/pgadmin/pgadmin4/",
  "versionRegex": "v([0-9]+\\.[0-9]+)/", "pickMax": true,
  "downloadUrl": "https://ftp.postgresql.org/pub/pgadmin/pgadmin4/v${version}/windows/pgadmin4-${version}-x64.exe",
  "assetName": "pgadmin4-${version}-x64.exe" }
```

- `versionUrl` — page to scrape
- `versionRegex` — regex with a capture group for the version
- `pickMax` — when `true`, find *all* matches and pick the highest version
  (useful for directory-index listings)
- `versionConstraint` — pin to a major/minor line; see
  [Pinning to a major version line](#pinning-to-a-major-version-line)
- `downloadUrl` / `assetName` — templates

### `sourceforge`

Uses a project's `best_release.json` API, preferring the Windows release.

```json
{ "id": "winscp", "name": "WinSCP", "enabled": true,
  "source": "sourceforge", "project": "winscp" }
```

- `project` — the SourceForge project slug
- `versionRegex` — optional; defaults to the first `x.y[.z]` in the filename

### `esri-patches`

Reads Esri's public patch feed
(`content.esri.com/patch_notification/patches.json`) and **alerts when a new
patch is published** — including patch/QFE-level releases — for the configured
products and ArcGIS versions. Detect-only: it never downloads (the bash scripts
in `scripts/` handle the Nexus sync).

```json
{ "id": "esri-patches-11.5", "name": "Esri ArcGIS Patches (11.5)",
  "enabled": true, "source": "esri-patches",
  "products": ["ArcGIS Server", "Portal for ArcGIS", "ArcGIS Data Store",
               "ArcGIS Enterprise", "ArcGIS GeoEvent Server"],
  "versions": ["11.5"], "platform": "All", "criticalOnly": false,
  "alertOnFirstRun": false }
```

- `products` — array (or comma-separated) matched against each patch's Products
- `versions` — ArcGIS versions to track, e.g. `["11.5"]`
- `platform` — `Linux` | `Windows` | `MacOS` | `All` (default `All`)
- `criticalOnly` — `true` to alert only on patches flagged Critical
- `alertOnFirstRun` — `false` (default) records the current patches as a
  baseline silently, then alerts on genuinely new ones; `true` alerts on every
  currently-published patch the first time too
- `feedUrl` — optional override of the feed URL

Unlike other sources, this tracks a **set** of patches (by `QFE_ID`) rather than
a single version. Each run diffs against the patches already seen and raises one
"update available" alert per new patch, with a link to the Esri patch page. In
`--status` and the dashboard it shows the patch count and the latest patch.

### `manual`

For software that cannot be auto-fetched (licensed, enterprise-only, or
bot-blocked). Nothing is downloaded. Optionally add a `versionCheck` block so it
still **detects new versions** and reports "update available — install yourself"
in the status report and the alert.

```json
{ "id": "acrobat-reader", "name": "Adobe Acrobat Reader", "enabled": false,
  "source": "manual",
  "note": "Distributed via Adobe's enterprise program. Version detection only.",
  "versionCheck": {
    "source": "json-feed",
    "versionUrl": "https://rdc.adobe.io/reader/products?lang=en&site=us&os=Windows%2011&api_key=dc-get-adobereader-cdn",
    "versionField": "products.reader.0.version"
  } }
```

- `note` — why it's manual / how to obtain it (shown in status)
- `versionCheck` — optional; a nested source spec (`json-feed`, `scrape`, ...)
  with the fields that source needs to extract a version (no `downloadUrl`).
  Omit it for items with no usable version feed (they stay purely informational).

To silence "update available" alerts for a version you've already installed by
hand, set `"acknowledgedVersion": "<version>"` on that entry in
`state/versions.json`.

### Template variables

`downloadUrl` and `assetName` templates support these `${...}` placeholders,
all derived from the extracted version (e.g. version `24.09`):

| Placeholder        | Example value | Notes                                  |
| ------------------ | ------------- | -------------------------------------- |
| `${version}`       | `24.09`       | the version as extracted               |
| `${versionPlain}`  | `24.09`       | leading `v` stripped                   |
| `${versionDigits}` | `2409`        | digits only, dots removed (7-Zip URLs) |
| `${versionMajor}`  | `24`          | first numeric segment                  |
| `${versionMinor}`  | `24.09`       | first two segments (e.g. GIMP `3.2`)   |

## Configured software

**Downloaded** (installer fetched and delivered to destinations):

| Software | Source | Software | Source |
| --- | --- | --- | --- |
| AWS CLI v2 | direct | Microsoft Edge WebView2 | direct |
| CloudWatch Agent | direct | Visual C++ Redist (x64) | direct |
| .NET Desktop Runtime 8 | direct | Visual C++ Redist (x86) | direct |
| .NET Desktop Runtime 10 | direct | Visual Studio Code | direct |
| Git | github | Node.js | json-feed |
| Google Chrome | direct | Notepad++ | github |
| Mozilla Firefox | json-feed | PyScripter | sourceforge |
| SSM Agent | direct | WinSCP | sourceforge |

**Detect-only** (`scrape` — reports new version, no download):

- 7-Zip, GIMP, pgAdmin 4, PuTTY

**Manual** (`source: manual`, `enabled: false`) — not downloadable; each has a
`note` explaining how to obtain it. Those marked *(detected)* also report when a
new version is available:

- **Adobe Acrobat Pro** *(detected)* — licensed; deploy via Adobe Admin Console.
- **Adobe Acrobat Reader** *(detected)* — enterprise distribution program only.
- **Microsoft Office 365** *(detected)* — Office Deployment Tool; detection
  tracks the Microsoft 365 Current Channel build.
- **Microsoft Office 2024** *(detected)* — same as above (Current Channel build
  as a proxy for the latest available build).
- **Charismathics** — smartcard middleware, vendor/enterprise channels only; no
  version feed.
- **Microsoft Visual Studio Pro** — licensed; use `vs_professional.exe --layout`
  for an offline layout; no simple version feed.
- **FileZilla** — the download site returns HTTP 403 to automated requests, so
  neither download nor detection works without spoofing a browser.

To start downloading a detect-only or manual item, add `"mode": "download"` with
a `downloadUrl`/`assetName` (or point it at a `direct`/`sourceforge` source) and
set `"enabled": true`.

## Run summary

After every run the tool logs a one-line cycle summary (downloaded / updates
available / up-to-date / errors) and prints per-item results as it goes. New
downloads and newly-detected versions also raise a desktop notification via
`node-notifier`. Everything is written to `logs/fetcher.log`, and the summary is
saved to `logs/last-report.txt`.

### Email summary

If SMTP is configured, the same run summary is emailed after each run (via
[Nodemailer](https://nodemailer.com/)). The message has two sections:

- **Downloaded** — a table of what was fetched, with a link to each delivered
  location (folder path and/or Nexus URL).
- **Update available — manual action required** — the detect-only and manual
  items whose version changed, each with a **Download** link and its note. For
  scrape items the link is the real version-specific installer URL; for licensed
  items (Adobe, Office) it's the vendor download/deployment page (`infoUrl`).

SMTP settings come from **environment variables** (no secrets in the repo):

| Env var            | Default | Purpose                                       |
| ------------------ | ------- | --------------------------------------------- |
| `SMTP_HOST`        | —       | SMTP server (required to send)                |
| `SMTP_PORT`        | `587`   | SMTP port (`465` for implicit TLS)            |
| `SMTP_SECURE`      | `false` | `true` for implicit TLS (port 465)            |
| `SMTP_USER`        | —       | Username (omit for unauthenticated relays)    |
| `SMTP_PASS`        | —       | Password/token                                |
| `ALERT_EMAIL_FROM` | —       | From address                                  |
| `ALERT_EMAIL_TO`   | —       | Recipients (comma-separated; required to send)|

If `SMTP_HOST` or `ALERT_EMAIL_TO` is unset, no email is sent — the summary is
just written to `logs/last-report.txt`. Verify settings with `--test-email`
(sends one diagnostic message). Nodemailer only sends *through* an SMTP server;
to reach a real inbox point it at an internal relay, Gmail (app password), AWS
SES, etc.

### Preview the email locally (no provider, no delivery)

A bundled SMTP catcher lets you see the rendered email without any account:

```powershell
npm run mailbox            # terminal 1: local SMTP catcher (127.0.0.1:1025)
npm run check:local        # terminal 2: full run, summary sent to the catcher
# or: npm run test-email:local   # just a one-off test message
```

Each captured message is saved as an `.eml` in `logs/inbox/` and opened with
your default mail app. The `--local` flag points SMTP at the catcher with no
auth and overrides nothing you've exported.

> Scheduled-task note: env vars set in a shell don't automatically reach the
> Windows Scheduled Task. If you use email, the Nexus destination, or
> `DOWNLOAD_DIR`, set those vars as **machine/user environment variables**
> (System Properties → Environment Variables, or
> `[Environment]::SetEnvironmentVariable(...,'Machine')`) so the task's `node`
> process inherits them.

### Notes on stability filtering

- **GitHub / SourceForge**: use the "latest release" / "best release" endpoints,
  which return stable builds (no pre-releases).
- **json-feed / scrape**: point at fields/pages that expose the stable version
  (e.g. Firefox's `LATEST_FIREFOX_VERSION`, GIMP's `LATEST-IS` marker), so RCs
  and betas are excluded.
- **direct**: the vendor's stable/GA URL by definition.

## SPOCC dependency audit

The fetcher can audit the software it delivers to **Nexus** against **SPOCC**
(the NGA software-approval system) and show each item's approval status —
approved / disapproved, its SWID, and when the audit last ran — on a dedicated
**SPOCC Audit** page in the dashboard. It runs automatically after each daily
fetch cycle and can also be triggered on demand.

It uses the `@Enterprise-GIS/spocc-check` npm package and defaults to
**simulated mode** (canned data, no token, no network), since the real SPOCC API
is only reachable from SBU or GitLab pipelines.

### Enabling / disabling the audit (e.g. in XC)

SPOCC auditing is **enabled by default**. The real SPOCC API is not reachable
from XC, so **turn the audit off there**. There are two ways; use whichever fits
your deployment. The environment variable wins over the config file.

**Option 1: environment variable (recommended for XC, no file edits)**

Set `SPOCC_ENABLED` on the container/service. Accepted values: `false` / `0` to
disable, `true` / `1` to enable. An unset or empty value falls back to the config
file.

- docker compose: `docker-compose.yml` already passes it through, so put it in
  the `.env` next to the compose file (or export it in the shell) and restart:

  ```
  SPOCC_ENABLED=false
  ```

  ```powershell
  docker compose up -d        # recreates the container with the new value
  ```

- plain `docker run`: add `-e SPOCC_ENABLED=false`.
- Kubernetes / XC platform: add `SPOCC_ENABLED=false` to the deployment's
  environment variables and redeploy.

**Option 2: config file**

Set the top-level `spocc.enabled` flag in `packages/fetcher/config/software.json`
(the key is optional; if it is missing the audit is enabled):

```json
"spocc": { "enabled": false }
```

Restart the server/container after editing so the setting is picked up.

**To turn it back on**, set `SPOCC_ENABLED=true` (or remove the variable) and
set `"enabled": true` in the config, then restart. If you set `SPOCC_ENABLED`
at all, it overrides the config, so remove it or change it there first.

**How to confirm it took effect**

- The log shows `SPOCC auditing is disabled; skipping the audit.` on each fetch
  cycle.
- The dashboard no longer shows the **SPOCC Audit** page in the left nav, and the
  help guide drops its SPOCC sections.
- `GET /api/status` returns `"spocc": { "enabled": false, ... }`.

**What changes when it is disabled**

- The audit does not run: not in the daily fetch cycle, and `POST /api/spocc/run`
  returns `409 {"error":"SPOCC auditing is disabled"}`.
- No calls are made to SPOCC.
- The run report and email omit SPOCC results and errors.
- Previously saved audit results are not shown.
- Nothing else changes: fetching, Nexus delivery, retention and uploads work as
  before.
### Enabling / disabling software downloads

Downloads are **enabled by default**. To stop the fetcher downloading and
delivering installers (e.g. in an environment that must not pull software), turn
them off with either option. The environment variable wins over the config file.

- **Environment variable:** set `DOWNLOADS_ENABLED=false` (`false` / `0` to
  disable, `true` / `1` to enable). Unset or empty falls back to the config.
  `docker-compose.yml` passes it through; restart after changing it.
- **Config file:** set the top-level flag in `packages/fetcher/config/software.json`
  (optional; if missing, downloads are enabled):

  ```json
  "downloads": { "enabled": false }
  ```

**What is skipped when disabled:** no installer is downloaded and nothing is
delivered to any destination (folder or Nexus) by the fetch cycle, including
`POST /api/run`.

**What still works:** version detection for entries that would have been
downloaded (the dashboard keeps showing latest versions and update alerts still
fire), detect-only / manual / Esri entries, drag-and-drop uploads
(`/api/dropzone-upload`), Nexus retention/purge and the SPOCC audit. `direct`
entries without a `versionSource` have no version to check without downloading,
so only their last-checked time is recorded.

**To confirm:** the log shows `Software downloads are disabled; checking
versions only.` each cycle, the run report/email says downloads were disabled,
the Overview shows a notice, and `GET /api/status` returns
`"downloads": { "enabled": false }`.

### Updating SWIDs

Each software entry's SWID is stored as a `swid` field on that entry in
`config/software.json`. The audit looks up this value per app; an entry with no
`swid` shows **"No known swid"** on the SPOCC Audit page.

The authoritative source of SWIDs is the **Common Baseline** spreadsheet
(`docs/CommonBaseline.xlsx`), which is gitignored (it's a sensitive, user-
supplied input, not repo source). To update SWIDs:

1. Get the current SWID values from the Common Baseline spreadsheet.
2. For each software entry in `config/software.json`, set its `swid` to the
   number for the matching product, e.g.:

   ```json
   {
     "id": "firefox",
     "name": "Mozilla Firefox",
     "swid": "3078"
   }
   ```

   Match by product — the spreadsheet's name and the config `name`/`id` don't
   always read identically (e.g. "Firefox" vs. "Mozilla Firefox"). A `swid` may
   be a plain registry number or a string; store it as a quoted string.

3. **Re-run the audit** so the change takes effect. The dashboard reads the
   last saved audit result (`state/spocc-audit.json`), not `software.json`
   directly, so edits don't appear until the audit runs again. Click **Run
   audit now** on the SPOCC Audit page, or run a fetch cycle (`npm run check`),
   which audits at the end.

Notes:

- An entry with no matching baseline product can be left without a `swid` — it
  will simply show "No known swid" (not an error).
- In **simulated mode**, real SWIDs resolve to status **"unknown"** because the
  canned SPOCC data only recognizes its own sample IDs. Real approval statuses
  (approved / disapproved / not found) appear only against the **live** SPOCC
  API in SBU/GitLab.

See **[docs/SPOCC-AUDIT.md](docs/SPOCC-AUDIT.md)** for setup (npm registry +
token, per-app SWIDs), simulated vs. live mode, the API, and troubleshooting.

## Notes

- **Stable only:** each source targets the vendor's stable channel; see
  [Notes on stability filtering](#notes-on-stability-filtering).
- **Deliver-then-record:** a downloaded file is staged once, then delivered to
  all destinations. The version is only marked "fetched" if **at least one**
  destination succeeds, so a failed Nexus upload (or unreachable folder) is
  retried on the next run.
- **No duplicate downloads:** if the tracked version already matches the latest
  (or, for `direct` sources, the content fingerprint is unchanged), it's skipped.
- **Detect-only never downloads:** `scrape`/`manual` items only compare versions
  and report "update available"; they alert once per new version, not every run.
- **Never downgrades:** for versioned sources the fetcher only downloads when
  the resolved version is strictly **greater** by semantic version than what was
  last fetched. If a vendor releases across concurrent lines (e.g. v24.2 today,
  a v23.5 point release tomorrow), it keeps the newer version and logs the skip.
  (`direct`/content-hash sources have no version to compare and are unaffected.)
- **Resilient cycle:** a failure on one entry is logged and the run continues —
  one broken source never blocks the others.
- **Alerts:** desktop notifications use `node-notifier`; the run summary can
  also be emailed (see [Email summary](#email-summary)). Both degrade gracefully
  — the same information is always in `logs/fetcher.log` / `logs/last-report.txt`.
- **GitHub rate limits:** unauthenticated requests are limited (~60/hour per IP).
  A once-daily check is far below that.
- **Scrape fragility:** `scrape` sources depend on page/markup that vendors can
  change without notice. If one stops resolving, update its `versionRegex` or
  `versionUrl`. Prefer `github`/`json-feed`/`sourceforge` when available.
- **Secrets:** Nexus and SMTP credentials are read only from environment
  variables, never the config file. Keep them out of source control.
