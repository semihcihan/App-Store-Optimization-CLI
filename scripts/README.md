# Scripts

This folder contains utility scripts for local debugging, telemetry inspection, and experiments.

## Dashboard performance baseline

Install the repository dependencies and Playwright's Chromium once. The benchmark itself runs offline.

```bash
npx playwright install chromium
npm run dashboard:perf
npm run dashboard:perf -- --sizes=1000 --samples=1
```

The default run builds a fresh SQLite database per sample with 50,000 keywords per app, two apps, and 200 ranked app IDs per keyword. Smaller sizes are available for smoke tests. The production UI and dashboard server run on an ephemeral loopback port with synthetic Apple metadata, a temporary home, and browser requests limited to the dashboard origin. Temporary files are removed after the run.

- **Startup.** The fixture holds the Apple lookup behind `GET /api/apps/metadata`. The browser opens cached rows, accepts input, and loads a different app's keywords before the lookup is released. The updated metadata then appears on the selected app.
- **Paging.** The browser clicks Next. API measurements cover the first, middle, and last pages in both apps, plus an owned-app rank filter and sort. The requests use the dashboard's table response.
- **SQLite write contention.** A separate connection holds a write lock. A cached keyword read sees the committed snapshot and a status read completes while a note save waits. When the lock is released, the note commits to the intended app.

The JSON lines report sample counts, p50, p95, and maximum. The default is three samples. Use more samples for tail latency and compare on the same machine with the same Node version, browser version, fixture size, and sample count. Use `npm run --silent dashboard:perf` for JSON lines without the npm header.

| Field | Measurement |
| --- | --- |
| `durationMs` | Time to usable startup, app switch while Apple is pending, new page rows, completion of an API response, or note save under contention. |
| `listeningToUsableMs` | Time from server bind to the first visible keyword row, selected app, and enabled keyword input. |
| `healthMs` | Lightweight `/health` round trips during the operation, with one probe at a time and a 20 ms gap. |
| `serverLoopPerRun` | How late a 10 ms server timer fires, with p95 and maximum per run. Short samples may have few readings. |
| `browserLongTasksMs` | Browser main-thread tasks of at least 50 ms during browser measurements. An `n` of zero means no long tasks were recorded. |
| `responseBytes` | Keyword page response size in bytes. |
| `cachedReadMs`, `statusReadMs` | Page and status response times while the external writer holds its lock. The note save duration includes the deliberate lock hold. |

Focused dashboard tests use deferred responses for ordering checks, including sign-in resumption, stale refresh commands, and saves during app switches.

```bash
npm test -- --watchman=false --runInBand --runTestsByPath cli/dashboard-ui/app.auth.test.tsx cli/dashboard-ui/app.behaviors.test.tsx cli/dashboard-server/server.routes.test.ts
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
