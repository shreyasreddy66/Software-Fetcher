# Container Build & Publish (Harbor)

Software Fetcher ships as a **single container image** (the backend serves the
React UI + JSON API and runs the daily scheduler and the SPOCC audit in one
process). This page explains how that image is built and published to **Harbor**
through the shared Enterprise-GIS pipeline, what CI/CD variables are required,
how to build it locally, and what the running container needs for a **live**
SPOCC audit.

---

## How it works (CI)

`.gitlab-ci.yml` includes the shared build/publish pipeline and declares one
image to build and publish:

```
include:
  - project: 'Enterprise-GIS/dev-ops/pipelines'
    file: '/container-build-publish.yml'
    ref: 'main'

build:app            # builds the image, pushes it to the GitLab Container Registry
publish:harbor:app   # retags + pushes it from the GitLab registry to Harbor
```

Pipeline stages: `test → security → prepare → build → publish`.

The shared pipeline runs **only on `gitlab.dso.xc.nga.mil`**, and only on: the
default branch, git tags, and scheduled (nightly) runs. Merge requests and other
branches run tests + security scans but do **not** build/publish images.

### Where the image lands

```
${HARBOR_HOST}/enterprise_gis_registry/<project-name-lowercased>/app:<tag>
```

For this project that is `.../software-fetcher/app`. Tags applied each run:

| Trigger | Tags |
| --- | --- |
| Always | `sha-<short-sha>` |
| Default branch | `latest` |
| Git tag | the tag name (e.g. `v1.2.0`) |
| Scheduled (nightly) | `nightly`, `nightly-<UTC-date>` |

### Why the build is customized

Unlike a plain app, this image installs the **private**
`@Enterprise-GIS/spocc-check` package (required for the SPOCC audit) from the
GitLab npm registry. The shared `.build` job only forwards `REGISTRY_HOST`, so
`build:app` overrides the build step to additionally:

1. enable BuildKit (`DOCKER_BUILDKIT=1`), and
2. pass an npm token to the Docker build as a **BuildKit secret**
   (`--secret id=npm_token,env=NPM_TOKEN`), never a build-arg or image layer.

The Dockerfile consumes that secret, writes a temporary `.npmrc` for the install,
and removes it — so the token never persists in any layer.

---

## Required CI/CD variables

Most are already defined at the **Enterprise-GIS group level** and inherited
automatically. Confirm these exist for the project:

| Variable | Scope | Purpose |
| --- | --- | --- |
| `HARBOR_HOST` | group | Harbor registry host (base image + publish target). |
| `HARBOR_USERNAME_PIPELINES` | group | Harbor pull/robot account username. |
| `HARBOR_TOKEN_PIPELINES` | group | Harbor robot account token. |
| `CI_REGISTRY*` | built-in | GitLab Container Registry (source image). Provided by GitLab. |
| `CI_JOB_TOKEN` | built-in | Fallback npm token (see below). Provided by GitLab. |
| `NPM_TOKEN` | **project or group (you may need to add)** | Token to read the private `@Enterprise-GIS/spocc-check` package. See below. |

### The npm token (`NPM_TOKEN`) — the one you likely need to set up

The build resolves the token as:

```
NPM_TOKEN = ${NPM_TOKEN:-$CI_JOB_TOKEN}
```

So it uses an explicit `NPM_TOKEN` CI/CD variable if present, otherwise falls
back to the job's built-in `CI_JOB_TOKEN`. Pick one:

- **Option 1 — rely on `CI_JOB_TOKEN` (no new variable):** `spocc-check` lives
  in a *different* GitLab project (project id **15073**). For this project's
  `CI_JOB_TOKEN` to read its package registry, that project must **allow** this
  project in its *CI/CD job token allowlist* (Settings → CI/CD → Job token
  permissions). If dev-ops can add Software Fetcher to the spocc-check project's
  allowlist, nothing else is needed.

- **Option 2 — add an `NPM_TOKEN` CI/CD variable (self-contained):** create a
  GitLab token (personal, group, or deploy token) with the
  **`read_package_registry`** scope and membership/visibility to the
  `Enterprise-GIS` group / project 15073, then add it as a **masked** CI/CD
  variable named `NPM_TOKEN` on this project (or the group). This is the most
  reliable option and doesn't depend on the other project's allowlist.

> If neither is in place, the image build fails at `npm ci` with a `403`/`401`
> from the GitLab npm registry.

---

## Building the image locally

A local build needs the Harbor base image **and** the npm token, with BuildKit
enabled for the secret.

```powershell
# 1. Authenticate to Harbor so the base image can be pulled.
docker login <harbor-host>

# 2. Provide the npm token (read_package_registry scope).
$env:NPM_TOKEN = "<your-gitlab-token>"

# 3. Build (BuildKit required for --secret).
$env:DOCKER_BUILDKIT = "1"
docker build `
  --build-arg REGISTRY_HOST=<harbor-host> `
  --secret id=npm_token,env=NPM_TOKEN `
  -t software-fetcher .
```

Or with Compose (reads `HARBOR_HOST` + `NPM_TOKEN` from your shell / `.env`):

```powershell
$env:DOCKER_BUILDKIT = "1"
docker compose build
docker compose up -d
```

Base-image build args (override only if needed):

| Arg | Default | Notes |
| --- | --- | --- |
| `REGISTRY_HOST` | _(required)_ | Harbor host for the Node base image. |
| `NODE_REPO` | `core_containers/base/node` | Base image repo path in Harbor. |
| `NODE_TAG` | `22.23.1` | Signed Node tag. |

> The GitLab npm registry uses an internal CA. The Dockerfile install sets
> `strict-ssl=false` for simplicity. To keep TLS verification on, bake your
> internal CA into the image / base image and drop that line.

---

## Running the container — simulated vs. LIVE SPOCC audit

Installing `spocc-check` (done at build time) is necessary but **not
sufficient** for a live audit. At runtime the audit has two modes:

| Mode | Env | Needs |
| --- | --- | --- |
| **Simulated** (default) | `SPOCC_SIMULATED` unset or `true` | nothing — uses canned sample data |
| **Live** | `SPOCC_SIMULATED=false` + `SPOCC_API_TOKEN=<token>` | network access to `spoccapi.apps.kubic.nga.mil` (SBU / GitLab-reachable) + real per-app SWIDs in `config/software.json` |

So for a **live** audit in the published image, run it where it can reach the
SPOCC API and set both variables (via compose `.env` or your orchestrator):

```
SPOCC_SIMULATED=false
SPOCC_API_TOKEN=<token from https://spocc.nga.mil/ui/api-key>
```

Get the SPOCC API token from `https://spocc.nga.mil/ui/api-key` (must be done
from within SBU). See [SPOCC-AUDIT.md](SPOCC-AUDIT.md) for the audit feature
itself (SWIDs, statuses, API).

Other runtime env (all optional, via `.env`): `SCHEDULE`, `NEXUS_URL` /
`NEXUS_USERNAME` / `NEXUS_PASSWORD`, `SMTP_*` / `ALERT_EMAIL_*`, `DOWNLOAD_DIR`.
The dashboard is served on port **8787**.

---

## Checklist

- [ ] `HARBOR_*` variables inherited from the Enterprise-GIS group.
- [ ] npm token available to the build — either the spocc-check project (15073)
      allowlists this project's `CI_JOB_TOKEN`, **or** an `NPM_TOKEN` CI/CD
      variable with `read_package_registry` scope is set.
- [ ] Shared pipeline `ref:` pinned to a tag once it is versioned (currently
      `main`).
- [ ] For a live audit: the runtime environment can reach the SPOCC API and sets
      `SPOCC_SIMULATED=false` + `SPOCC_API_TOKEN`, with real SWIDs in config.
