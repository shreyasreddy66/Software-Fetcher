# Bash Scripts
This directory contains Bash scripts that are meant to be run manually by an operator or called directly by another tool.

Use this location for operational helpers, one-off maintenance workflows, and scripts that another automation layer invokes explicitly. Use `../tasks` for scripts that are managed as recurring scheduled tasks, such as cron-driven jobs.

## Scripts
- `patch-finder-wrapper.sh`: wraps Esri PatchFinder so operators or tools can list installed ArcGIS products and patches without stepping through the interactive PatchFinder menu.
- `sync-esri-patches-to-nexus.sh`: reads Esri patch metadata, filters patches by product, version, platform, and optional criticality, checks Nexus for existing artifacts, and uploads missing patch files.

## Script Details

### `patch-finder-wrapper.sh`
Runs Esri PatchFinder and extracts installed ArcGIS product or patch names from its interactive menu output. PatchFinder only reports installations for the user that owns the ArcGIS installation, so the wrapper runs as the detected `oats*` user by default or as the user supplied with `-u`.

#### Requirements
The script expects these tools and permissions to be available:

- `bash`
- `grep`
- `sed`
- `tail`
- `whoami`
- Esri PatchFinder, defaulting to `/opt/esri/patchfinder/PatchFinder`
- `sudo` permission to run as the selected ArcGIS installation user when that user is different from the current user

#### Usage Examples
List installed ArcGIS products (`-c`):

```bash
./patch-finder-wrapper.sh -c
```

List installed ArcGIS patches (`-p`):

```bash
./patch-finder-wrapper.sh -p
```

List installed products and patches (`-c -p`) and specify the ArcGIS installation user (`-u <username>`):

```bash
./patch-finder-wrapper.sh -c -p -u oatsuser
```

Use a non-default PatchFinder path (`-f <path>`):

```bash
./patch-finder-wrapper.sh -p -f /path/to/PatchFinder
```

### `sync-esri-patches-to-nexus.sh`
Mirrors Esri patch installers into Nexus so infrastructure automation can install controlled internal copies instead of downloading directly from Esri at runtime.

#### Nexus Layout
Esri patch installers are stored in Nexus at:

```text
<nexusRepository>/software/esri/<version>/patches/<filename>
```

For Nexus checks and uploads, provide the Nexus host with `--nexus-host` or the `nexusHost` config value. Provide
the Nexus repository with `--nexus-repository` or the `nexusRepository` config value. Use `--nexus-base-path` or
`nexusBasePath` to override the default base path.

#### Requirements
The script expects these tools to be available:

- `bash`
- `curl`
- `jq`
- `mktemp`
- `sed`
- `awk`
- `column`
- `sort`
- `sha256sum`
- `md5sum`

#### Nexus Connection And Authentication
Set the Nexus connection and authentication values before checking or uploading artifacts. The config file can
provide the host and auth values directly or retrieve them from environment variables.

Authentication must be provided in one of these ways:

- `nexusAuth.token`: prebuilt Basic auth token
- `nexusAuth.username` and `nexusAuth.password`: username/password pair

#### Configuration File
The script can read products, versions, platform, patch feed URL, Nexus host, Nexus repository, Nexus base path,
and Nexus authentication from JSON:

```json
{
  "products": ["ArcGIS Server", "Portal for ArcGIS"],
  "versions": ["11.5"],
  "platform": "Linux",
  "patchFeedUrl": "https://content.esri.com/patch_notification/patches.json",
  "nexusHost": {
    "type": "env",
    "name": "ESRI_PATCH_NEXUS_HOST"
  },
  "nexusRepository": "raw-artifacts",
  "nexusBasePath": "software/esri",
  "nexusAuth": {
    "username": {
      "type": "env",
      "name": "ESRI_PATCH_NEXUS_USER"
    },
    "password": {
      "type": "env",
      "name": "ESRI_PATCH_NEXUS_PASS"
    }
  }
}
```

String-valued config fields can be literal strings or environment-variable value providers:

```json
{
  "nexusRepository": "raw-artifacts",
  "nexusHost": {
    "type": "env",
    "name": "ESRI_PATCH_NEXUS_HOST"
  }
}
```

Products and versions may also be arrays or comma-separated strings. If they use a value provider, the environment
variable should contain a comma-separated string. Nexus authentication can provide either `nexusAuth.token` or both
`nexusAuth.username` and `nexusAuth.password`; each of those values can be a literal string or value provider.

When a value appears in the config file and is also supplied on the command line, the command-line value overrides
the config value and the script prints a warning.

This directory includes `sync-esri-patches-to-nexus-linux-config.json`, which targets Linux patches for ArcGIS Data Store, ArcGIS Enterprise, ArcGIS Server, and Portal for ArcGIS version 11.5.

#### Usage Examples
List matching Esri patch candidates without checking Nexus:

```bash
./sync-esri-patches-to-nexus.sh \
  --versions 11.5 \
  --products "ArcGIS Server,Portal for ArcGIS" \
  --list-candidates
```

Dry-run missing Nexus uploads from a config file:

```bash
./sync-esri-patches-to-nexus.sh \
  --config-file ./sync-esri-patches-to-nexus-linux-config.json \
  --dry-run
```

Dry-run critical patches only:

```bash
./sync-esri-patches-to-nexus.sh \
  --config-file ./sync-esri-patches-to-nexus-linux-config.json \
  --critical-only \
  --dry-run
```

Upload all missing critical patches without prompting:

```bash
./sync-esri-patches-to-nexus.sh \
  --config-file ./sync-esri-patches-to-nexus-linux-config.json \
  --critical-only \
  --silent
```

#### Notes
- The interactive missing-patch menu is sorted by product type and then release date from oldest to newest.
- Existing Nexus artifacts are detected with a HEAD request before upload.
- Downloaded files are checksum-validated when Esri publishes SHA256 or MD5 values.
- Use `--feed-file` for repeatable testing with a local Esri `patches.json` file.
- Use `--insecure` only for internal hosts where TLS validation cannot be configured with `--ca-certificates`.
