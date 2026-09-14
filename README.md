# Software Fetcher

A Node.js backend that detects and fetches the latest **stable** releases of
configurable software, saves the installers into a download directory, tracks
which version was last fetched, and alerts you when a new version is downloaded.

Runs on a daily schedule (cron-style). Ships configured for **Notepad++**, and
is easy to extend to other software.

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
    sources/github.js         <- GitHub Releases "latest stable" resolver
  scripts/register-task.ps1   <- registers the daily Windows Scheduled Task
  logs/                        <- runtime logs (created on first run)
  state/versions.json          <- tracked versions (created on first run)
```

Downloaded installers are saved to the folder set in `config/software.json`
(`downloadDir`). By default that is:

```
C:\Users\shr14893\OneDrive - Esri\Desktop\Kubernetes
```

## Install

```powershell
cd "C:\Users\shr14893\OneDrive - Esri\Desktop\CRON"
npm install
```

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
cd "C:\Users\shr14893\OneDrive - Esri\Desktop\CRON"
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
  "downloadDir": "C:\\Users\\shr14893\\OneDrive - Esri\\Desktop\\Kubernetes",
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
| `downloadDir`  | Folder where installers are saved.                                  |
| `schedule`     | Cron expression for daemon mode.                                    |
| `id`           | Unique key used for version tracking.                               |
| `name`         | Human-readable name (used in logs/alerts).                          |
| `enabled`      | Set `false` to skip an entry.                                       |
| `source`       | Release source strategy. Currently: `github`.                       |
| `repo`         | For `github`: the `owner/name` repository.                          |
| `assetPattern` | Regex matched against release asset filenames to pick the installer.|

### Adding more software (GitHub-hosted)

Add another object to the `software` array. For example, PowerToys:

```json
{
  "id": "powertoys",
  "name": "PowerToys",
  "enabled": true,
  "source": "github",
  "repo": "microsoft/PowerToys",
  "assetPattern": "PowerToysSetup-.*-x64\\.exe$"
}
```

The GitHub source uses the `/releases/latest` endpoint, which returns the most
recent non-prerelease, non-draft release — i.e. stable only.

## Notes

- **Stable only:** enforced by using GitHub's "latest" release endpoint and
  rejecting anything flagged as a pre-release or draft.
- **No duplicate downloads:** if the installer file already exists, or the
  tracked version already matches the latest, it skips the download.
- **Alerts:** desktop notifications use `node-notifier`. If notifications don't
  appear, the alert is still written to `logs/fetcher.log`.
- **GitHub rate limits:** unauthenticated requests are limited (~60/hour per IP).
  A once-daily check is far below that.
