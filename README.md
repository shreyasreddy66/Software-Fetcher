# Software Fetcher

A Node.js backend that detects and fetches the latest **stable** releases of
configurable software, saves the installers into a download directory, tracks
which version was last fetched, and alerts you when a new version is downloaded.

Runs on a daily schedule (cron-style). Ships configured for 20+ applications
(Notepad++, Chrome, Firefox, Node.js, VS Code, Git, 7-Zip, the .NET runtimes,
AWS tooling, and more), and is easy to extend to others by editing one config
file.

## What it does

1. Checks each configured software for its latest **stable** release
   (pre-releases / betas / alphas are ignored).
2. Compares that against the last version it fetched.
3. If a newer version exists, downloads the installer into the download folder.
4. Records the version + timestamp so it can report what is installed vs latest.
5. Fires an alert (desktop notification + log) when a new installer is fetched.

## Layout

```
CRON/                         <- application code (this project)
  config/software.json        <- what to fetch, where to save, schedule
  src/
    index.js                  <- entry point / CLI
    fetcher.js                <- orchestration (check -> fetch -> track -> alert)
    downloader.js             <- HTTPS download with redirect handling
    state.js                  <- persisted version tracking
    logger.js                 <- console + file logging (logs/fetcher.log)
    alerter.js                <- desktop notification + log alert
    http.js                   <- shared HTTPS helpers (getText/getJson/headInfo)
    template.js               <- ${version} template substitution + transforms
    sources/
      github.js               <- GitHub Releases "latest stable" resolver
      direct.js               <- stable/unversioned URL + change detection
      json-feed.js            <- version from a JSON API + templated URL
      scrape.js               <- version from an HTML page + templated URL
      sourceforge.js          <- SourceForge best_release.json resolver
  scripts/register-task.ps1   <- registers the daily Windows Scheduled Task
  logs/                        <- runtime logs (created on first run)
  state/versions.json          <- tracked versions (created on first run)
```

Downloaded installers are saved to the folder set by `downloadDir` in
`config/software.json`. **By default this is a `downloads/` folder inside the
project**, so the tool works on any machine with no path edits. See
[Choosing where downloads go](#choosing-where-downloads-go) to customize it.

## Install

Clone/copy the project anywhere, then:

```powershell
cd path\to\CRON
npm install
```

No path configuration is required to get started.

## Usage

Run a single check now (this is what the daily job runs):

```powershell
npm run check
# or: node src/index.js --once
```

Show status (last fetched vs latest known, per software):

```powershell
npm run status
# or: node src/index.js --status
```

Run as a long-lived daemon that self-schedules daily (keeps a process alive):

```powershell
npm run daemon
# or: node src/index.js --daemon
```

## Daily schedule (the "cron job")

There are two ways to run it once a day:

### Option A — Windows Task Scheduler (recommended)

This fires daily even when no process is running. Registers a task that runs
`node src/index.js --once`:

```powershell
cd path\to\CRON
.\scripts\register-task.ps1               # default 9:00 AM daily
.\scripts\register-task.ps1 -Time "07:30" # custom time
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

Edit `config/software.json`:

```json
{
  "downloadDir": "",
  "schedule": "0 9 * * *",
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

| Field          | Meaning                                                             |
| -------------- | ------------------------------------------------------------------- |
| `downloadDir`  | Folder where installers are saved. Leave `""` for the portable default (see below). |
| `schedule`     | Cron expression for daemon mode.                                    |
| `id`           | Unique key used for version tracking.                               |
| `name`         | Human-readable name (used in logs/alerts).                          |
| `enabled`      | Set `false` to skip an entry.                                       |
| `source`       | Release source strategy: `github`, `direct`, `json-feed`, `scrape`, `sourceforge`, or `manual`. |

Fields beyond these depend on the `source` — see [Source types](#source-types).

### Choosing where downloads go

`downloadDir` is portable — it works on any machine without editing paths.
The value is resolved as follows:

| `downloadDir` value      | Resolves to                                          |
| ------------------------ | ---------------------------------------------------- |
| `""` (empty) or omitted  | `<project>/downloads` (the default)                  |
| `"downloads/installers"` | relative to the project root                         |
| `"${cwd}/installers"`    | `${cwd}` = the project root                          |
| `"~"` or `"~/Downloads"` | the current user's home directory (any OS)           |
| `"D:\\Installers"`       | an absolute path, used as-is                         |

You can also override the directory at runtime without touching the config by
setting the `DOWNLOAD_DIR` environment variable:

```powershell
$env:DOWNLOAD_DIR = "D:\Installers"; npm run check
```

The chosen folder is created automatically if it doesn't exist.

## Source types

Each software entry declares a `source`. Adding new software is usually just a
new config entry — no code changes. The five fetchable sources plus `manual`:

### `github`

Uses GitHub's `/releases/latest` endpoint (returns the most recent
non-prerelease, non-draft release — stable only).

```json
{ "id": "git", "name": "Git", "enabled": true, "source": "github",
  "repo": "git-for-windows/git", "assetPattern": "Git-.*-64-bit\\.exe$" }
```

- `repo` — `owner/name`
- `assetPattern` — regex to pick the installer asset from the release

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
- `assetName` — filename to save as (defaults to the URL basename)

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
  `"first"` or `"max-semver"`)
- `downloadUrl` / `assetName` — templates (see [template variables](#template-variables))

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
- `downloadUrl` / `assetName` — templates

### `sourceforge`

Uses a project's `best_release.json` API, preferring the Windows release.

```json
{ "id": "winscp", "name": "WinSCP", "enabled": true,
  "source": "sourceforge", "project": "winscp" }
```

- `project` — the SourceForge project slug
- `versionRegex` — optional; defaults to the first `x.y[.z]` in the filename

### `manual`

For software that cannot be auto-fetched (licensed, enterprise-only, or
bot-blocked). Nothing is downloaded; the entry is documented in `--status`.

```json
{ "id": "office-365", "name": "Microsoft Office 365", "enabled": false,
  "source": "manual", "note": "Deployed via the Office Deployment Tool ..." }
```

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

Enabled and auto-fetched:

| Software | Source | Software | Source |
| --- | --- | --- | --- |
| 7-Zip | scrape | Microsoft Edge WebView2 | direct |
| AWS CLI v2 | direct | Visual C++ Redist (x64) | direct |
| CloudWatch Agent | direct | Visual C++ Redist (x86) | direct |
| .NET Desktop Runtime 8 | direct | Visual Studio Code | direct |
| .NET Desktop Runtime 10 | direct | Node.js | json-feed |
| GIMP | scrape | Notepad++ | github |
| Git | github | pgAdmin 4 | scrape |
| Google Chrome | direct | PuTTY | scrape |
| Mozilla Firefox | json-feed | PyScripter | sourceforge |
| SSM Agent | direct | WinSCP | sourceforge |

Listed but **not** auto-fetched (`source: manual`, `enabled: false`) — each has
a `note` in the config explaining why and how to obtain it:

- **Adobe Acrobat Pro** — licensed; deploy via Adobe Admin Console.
- **Adobe Acrobat Reader** — enterprise distribution program only.
- **Charismathics** — smartcard middleware, vendor/enterprise channels only.
- **Microsoft Office 365 / Office 2024** — deployed via the Office Deployment
  Tool (setup.exe + configuration.xml), not a single installer.
- **Microsoft Visual Studio Pro** — licensed; use `vs_professional.exe --layout`
  for an offline layout.
- **FileZilla** — the download site returns HTTP 403 to automated requests, so
  it can't be fetched without spoofing a browser.

To auto-fetch any of these later, point its entry at an approved
`direct`/`scrape`/`sourceforge` source and set `"enabled": true`.

### Notes on stability filtering

- **GitHub / SourceForge**: use the "latest release" / "best release" endpoints,
  which return stable builds (no pre-releases).
- **json-feed / scrape**: point at fields/pages that expose the stable version
  (e.g. Firefox's `LATEST_FIREFOX_VERSION`, GIMP's `LATEST-IS` marker), so RCs
  and betas are excluded.
- **direct**: the vendor's stable/GA URL by definition.

## Notes

- **Stable only:** each source targets the vendor's stable channel; see
  [Notes on stability filtering](#notes-on-stability-filtering).
- **No duplicate downloads:** if the tracked version already matches the latest
  (or, for `direct` sources, the content fingerprint is unchanged and the file
  is still present), the download is skipped.
- **Resilient cycle:** a failure on one entry is logged and the run continues to
  the next — one broken source never blocks the others.
- **Alerts:** desktop notifications use `node-notifier`. If notifications don't
  appear, the alert is still written to `logs/fetcher.log`.
- **GitHub rate limits:** unauthenticated requests are limited (~60/hour per IP).
  A once-daily check is far below that.
- **Scrape fragility:** `scrape` sources depend on page/markup that vendors can
  change without notice. If one stops resolving, update its `versionRegex` or
  `versionUrl`. Prefer `github`/`json-feed`/`sourceforge` when available.
