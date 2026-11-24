# Scripts

This folder contains utility scripts for local debugging, telemetry inspection, and experiments.

## Dashboard performance baseline

Install the repository dependencies and Playwright's Chromium once. The benchmark itself runs offline.

```bash
npx playwright install chromium
npm run dashboard:perf
npm run dashboard:perf -- --sizes=1000 --samples=1
```

Each sample builds on a fresh SQLite fixture with 1,000, 10,000, or 50,000 keywords associated with both a research app and an owned app. Each keyword has 200 ordered app IDs. The script runs the production UI build and dashboard server on an ephemeral loopback port. It deletes its temporary build and fixture data after the run. Apple and npm HTTP responses are simulated, browser requests outside the dashboard origin are blocked, and the server uses a temporary home and a simulated credential store.

The startup scenarios use fresh keywords, expired keyword rankings with the first refresh batch held open, and fresh keywords with a stale owned-app lookup held until the first usable view. The last scenario checks that the input and app selector work while Apple is still pending and that the metadata updates the selected app after release. The paging scenarios cover a browser Next click, first, middle, and last API pages in each app, and an owned-app rank filter and sort. The API timing cases request the dashboard table projection. The reauthentication scenario starts from an Add Keywords action. It checks auth status, a cached page read, and duplicate-start rejection during a held Keychain lookup. It then holds Apple's proof challenge until the input and app selector have been exercised and runs the real SIRP and proof computation against synthetic data. It checks that the add resumes once against the original app. Live Apple, Keychain, and keyword enrichment timing are outside the fixture. A contention scenario holds a write lock from the benchmark process while the dashboard reads a page and serves status requests. It then releases the lock and confirms the pending note lands on the intended app.

The JSON lines include sample counts, p50, p95, and max. Compare runs on the same machine with the same browser, Node version, fixture size, and sample count. The default is three samples per size, so increase `--samples` for more reliable tail percentiles. Use `npm run --silent dashboard:perf` to capture the JSON lines without the npm header.

| Field | Measurement |
| --- | --- |
| `durationMs` | Navigation until the first visible keyword row, selected app, and enabled input. For paging it is click to replacement rows or HTTP request to full body. For reauth it is challenge release to successful auth status. The control scenarios time input and app selection while a simulated upstream response is held. |
| `listeningToUsableMs` | Server bind announcement until the browser can use the first view, including startup refresh work ahead of the first HTTP response. |
| `discoveryMs` | Server bind announcement until refresh reports the eligible count, or completes with zero candidates. The fixture polls refresh status while the browser loads its first page. |
| `healthMs` | Lightweight `/health` round trips during each operation, with one probe at a time and a 20 ms gap. |
| `serverLoopPerRun` | How late a 10 ms server timer fires, with p95 and maximum reported per run. Short samples may have few readings. |
| `browserLongTasksMs` | Browser main-thread tasks of at least 50 ms observed during each browser measurement. An `n` of zero means no long tasks were recorded. |
| `responseBytes` | Keyword page response size in bytes. |
| `proofAttemptsPerRun` | Hash attempts per 18-bit challenge. The production proof includes the current UTC timestamp, so attempts vary between runs. Use this count when comparing auth wall time. |

The dashboard behavior tests hold requests open to verify view ownership. They cover a favorite save after switching apps, an old poll returning after a save, superseded page and search reads, and dialog requests that finish out of order.

```bash
npm test -- --watchman=false --runInBand -t "keeps the new app's rows"
```

## Bugsnag Export

Use [`bugsnag-export-events.sh`](./bugsnag-export-events.sh) to export hosted Bugsnag events (full reports) and generate a quick noise summary.

### Prerequisites

- `curl`
- `jq`
- A Bugsnag Personal Auth Token (PAT)

### Setup

```bash
export BUGSNAG_TOKEN="your_personal_auth_token"
```

Optional:

```bash
export BUGSNAG_BASE_URL="https://api.bugsnag.com"
# Use https://api.bugsnag.smartbear.com if your org is hosted there

export PER_PAGE="100"
export BASE_ISO="2026-03-01T00:00:00Z"
export OUTPUT_DIR=".artifacts/bugsnag-events"
```

### Commands

```bash
# 1) List organizations visible to your PAT
./scripts/bugsnag-export-events.sh orgs

# 2) List projects under an organization
./scripts/bugsnag-export-events.sh projects <organization_id>

# 3) Export events for one project
./scripts/bugsnag-export-events.sh events <project_id>
```

### Output

Exports are written to `OUTPUT_DIR` (default: `.artifacts/bugsnag-events/`):

- `bugsnag-project-<project_id>-<timestamp>.ndjson`: raw events (one JSON object per line)
- `bugsnag-project-<project_id>-<timestamp>-summary.txt`: grouped counts for:
  - `telemetryClassification`
  - `telemetryDecisionReason`
  - `source`
  - `operation`

## Node Sourcemap

Use [`upload-node-sourcemaps.js`](./upload-node-sourcemaps.js) to upload the CLI Node sourcemap.

### Setup

```bash
export BUGSNAG_API_KEY="your_bugsnag_api_key"
```

### Command

```bash
npm run upload-sourcemap
```

## GitHub Release Integration

Release workflow (`.github/workflows/release.yml`) uploads sourcemaps automatically when configured:

- Required secret: `BUGSNAG_API_KEY`
