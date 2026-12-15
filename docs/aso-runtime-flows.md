# ASO Runtime Flows

## Scope
Runtime flow contracts across CLI commands, local dashboard API, and ASO services.

## Runtime Requirement
- Runtime: Node.js `>=18.14.1`.
- Local development/build: Node.js `>=20.19.0`.

## Operational Prerequisite
- Apple Search Ads setup is required only for ASO command flows (`aso ...`).
- Required setup items:
  - Apple Search Ads account
  - Linked App Store Connect account in Apple Search Ads
  - App ID for primary ASO popularity context

## Trigger Map
- `aso`: resolve Primary App ID, start dashboard server (`127.0.0.1:3456` by default, configurable through `ASO_DASHBOARD_HOST` and `ASO_DASHBOARD_PORT`, with auto-fallback to a free port when occupied), start startup refresh manager.
- `aso keywords "..."`: run full keyword pipeline and print envelope result (`items`, `failedKeywords`, `filteredOut`); accepted/filtered rows include brand classification (`isBrandKeyword`) when available.
- `aso keywords "..." --exclude-existing`: skip keywords already associated with the target app/country before metric evaluation and report them as `filteredOut(already_associated)`.
- `aso keywords "..." --stdout`: machine-friendly mode; emits JSON-only stdout, uses the shared recovery path with saved credentials and returns guidance when Apple requires input.
- `aso auth`: run only Apple Search Ads reauthentication.
- `aso reset-credentials` attempts to clear macOS Keychain credentials and local Apple Ads cookies and names any store it could not clear.
- Any `aso` process start emits PostHog `cli_started` telemetry using a persisted user id at `~/.aso/config.json` (`userId`), then flushes telemetry on normal/error exits.
- MCP `aso_evaluate_keywords`: accept explicit keywords (max 100), run `aso keywords "<comma-separated-keywords>" --stdout`, return evaluated keyword results.
- Dashboard API mutations: app add (single-item POST; UI may batch multiple selections), app delete, keyword add/delete, keyword favorite toggle, keyword notes update, auth start/respond, setup start/respond, refresh start/stop, dashboard settings update.

## Boundary Ownership
- Domain policy (`cli/domain/keywords/*`, `cli/domain/errors/*`) is shared across CLI/server/UI for country guardrails, keyword normalization, limits, and dashboard-safe error/message mapping.
- `keywordPipelineService` (`cli/services/keywords/keyword-pipeline-service.ts`) runs the shared metric pipeline for CLI and dashboard requests.
- Dashboard keyword workflows (`cli/dashboard-server/keyword-workflows.ts`) capture app and keyword targets, own conflicts and one-use retry IDs, call the metric pipeline, and return typed counts and recovery details. Keyword HTTP handlers validate the request and write the response.
- `keywordWriteRepository` (`cli/services/keywords/keyword-write-repository.ts`) is the only write-side owner for keyword cache rows, failure rows, competitor app docs, and previous-position updates.
- Shared services emit interactive prompts. The CLI prompts in the terminal. On the dashboard, auth and setup each have a prompt session that tracks the active operation and prompt. Both response routes check the prompt ID and validate the answer before advancing the session.
- Dashboard `App` composes the sidebar, keyword workspace, settings, and prompt dialogs. It passes the selected app and shared refresh and sign-in controls to those features. Table actions and menus live with the keyword workspace, app commands and menus live with the sidebar, and settings owns its form reads and writes.
- Dashboard HTTP dispatch (`server.ts`) declares each method and path together with its handler, database preparation, and foreground treatment. Health, auth status, and refresh status respond independently of database preparation. Cached keyword pages use their database task directly. Setup status reads the configured Primary App ID and waits for preparation.
- Dashboard HTTP support lives in these modules.
  - auth state (`auth-state.ts`)
  - setup state (`setup-state.ts`)
  - request/response helpers (`http-utils.ts`)
  - apps handlers (`apps-handler.ts`)
  - keyword/app-doc handlers (`routes/keyword-handlers.ts`, `routes/app-doc-handlers.ts`)
  - static assets (`static-files.ts`)
- `cli/cli.ts` owns machine-readable stdout failure formatting for `aso keywords --stdout`; parser hooks may classify failures, but stdout JSON emission happens in one top-level path only.

## Flow A: CLI Keyword Fetch
1. Normalize and validate keywords.
2. Cache lookup (`/aso/cache-lookup`).
3. Classify misses:
   - popularity missing/expired -> fetch popularity from Search Ads, then full enrich.
   - live popularity selects cookies for the API URL on every attempt. After a rejection, the operation tries saved-session renewal and repeats the same batch, then starts or joins at most one credential sign-in if Apple still requires it. Continued rejection ends the operation before keyword isolation.
   - popularity requests use bounded batch retries (default: 2 total attempts). Search Ads deadlines from `Retry-After` on `429` or `503` are shared by CLI and dashboard processes using the same SQLite database. A terminal `429` or active retry deadline ends keyword isolation and persists retryable failures for unfinished keywords.
   - popularity fresh + difficulty/order incomplete -> full enrich with cached popularity.
   - popularity fresh + difficulty complete + order expired -> order-only refresh.
   - when `--min-popularity` is set, rows below threshold are marked `filteredOut(low_popularity)` and skip enrich/difficulty calculation.
4. Save initial popularity for new keywords. Keep existing rows unchanged until enrichment succeeds, including when a popularity filter skips enrichment.
5. Enrich required keywords (`/aso/enrich`) and persist enriched keywords + competitor app docs.
   - Search-page bundle results are excluded from top-app difficulty input; only app-like results feed top-id difficulty hydration.
   - For top difficulty docs, enrichment fetches configured additional locales for the country and stores locale-keyed `name/subtitle` under competitor docs (`aso_apps.additionalLocalizations`) for per-localization keyword matching.
   - Search lockups classify Arcade apps using `offerDisplayProperties.offerType` or nested `purchaseConfiguration.isArcadeApp`. This optional, request-scoped `isArcade` hint is carried through top-doc hydration and retries; it is not stored in SQLite. Known Arcade IDs go directly to country-specific iTunes Lookup, with no primary App Store fallback. Other IDs use App Store lookup, then iTunes for unavailable, malformed, or incomplete results. Existing subtitle/localization enrichment is retained.
   - For `appCount>=5`, enrichment backfills missing top ids from cache/lookup and retries unresolved ids once; if still incomplete, keyword enrichment fails with `INSUFFICIENT_DOCS` instead of persisting fallback score `1`.
   - When the same top app id keeps returning incomplete lookup docs, enrichment applies a short in-process cooldown before trying that id again for nearby keywords.
   - During enrichment, brand classification is computed as `isBrandKeyword` from top-doc publisher signals (`publisherName`) after hydration/backfill; this is a flag only and does not adjust difficulty scores.
6. Refresh order-only keywords and persist updated `orderedAppIds` + `appCount` without refetching popularity.
   - A successful rank-only refresh clears the order failure and preserves failed popularity or enrichment. Reading a cache hit preserves the existing failure status.
   - Order refresh may include lightweight app metadata from search-page parsing, but Flow A persists only keyword order fields in this step; competitor doc cache (`aso_apps`) is hydrated later by Flow E endpoints when docs are missing/expired.
7. Association write policy (`app_keywords`):
   - `--no-associate`: skip association writes.
   - association runs only after a successful pipeline return (no write on thrown failures).
   - no filters: associate requested keywords.
   - any filter active (`--min-popularity`, `--max-difficulty`, and/or `--exclude-existing`): associate accepted `items` only.
   - target app comes from `--app-id`; defaults to `research` when omitted.
   - `--exclude-existing` uses this same target app resolution, checks `app_keywords` for `(appId, country)`, and filters only already associated keywords.
8. Apply post-enrichment difficulty threshold when `--max-difficulty` is set:
   - rows above threshold are marked `filteredOut(high_difficulty)` and excluded from `items`.

### Flow A1: CLI Keyword Fetch in `--stdout` Mode
1. Run Flow A with the same saved-session and credential recovery allowance. Use saved credentials silently.
2. Resolve Primary App ID without prompting. Precedence is `--primary-app-id`, `ASO_PRIMARY_APP_ID`, then the locally saved value.
3. If Primary App ID is missing, return guidance to set it through the flag, environment variable, or interactive setup.
4. If Apple requires user input, exit with guidance to run `aso auth` in a terminal.
5. Keep the same association policy as Flow A, including `--no-associate`. Stdout contains one JSON envelope on success or failure.
6. Success exits with code `0` and returns `items`, `failedKeywords`, and `filteredOut`.
   - `--exclude-existing` adds skipped rows to `filteredOut` with `reason="already_associated"`.
7. Failure output envelope is machine-parseable JSON on stdout:
    - `error.code` (`CLI_VALIDATION_ERROR` or `CLI_RUNTIME_ERROR`)
    - `error.message`
    - optional `error.help`
    - exactly one failure envelope is emitted per failed run.
    - parser/CLI-option failures emit `CLI_VALIDATION_ERROR`; command-execution failures (for example missing Primary App ID during handler execution) emit `CLI_RUNTIME_ERROR`.
8. Suppress CLI startup update notifications and keep logger failure text off stdout so output remains machine-parseable JSON.

## Flow B: Dashboard Add Keywords (`POST /api/aso/keywords`)
1. Validate and normalize input.
   - Requests over `100` normalized keywords fail immediately before app-association lookups.
2. Capture the selected app, country, and last deletion ID for each keyword without an existing association.
3. Run stage-1 popularity. A new association can reuse cached metrics during sign-in. A live popularity request can start or join shared recovery.
4. Create each association only if it is still absent and its last deletion ID matches the original request. The write worker checks these conditions and the app instance in one SQLite transaction. A delete during popularity fetch or reauthentication cancels that keyword in the pending batch.
5. Return `201` with `{ cachedCount, pendingCount, failedCount }` for newly created associations and `skippedCount` when the original target changed. A popularity failure with HTTP `503` adds `searchAdsUnavailable=true` and tells the user to retry the failed keywords later.
6. Persist any popularity-stage failures in `aso_keyword_failures`.
7. `GET /api/aso/keywords` (app-scoped) keeps app-associated failed keywords visible with `keywordStatus="failed"` even when no `aso_keywords` row exists yet (for example, popularity-stage failures).
   - App-scoped keyword reads are always paginated and require `appId`, with server-side search/filter/sort (`keyword`, `minPopularity`, `maxDifficulty`, `brand`, `favorite`, `minRank`, `maxRank`, `sortBy`, `sortDir`, `page`, `pageSize`); `sortBy=addedAt` uses the app-specific association timestamp.
   - Paginated response shape is `{ items, page, pageSize, totalCount, totalPages, hasPrevPage, hasNextPage, associatedCount, failedCount, pendingCount, hasPendingAdd? }`. While an add is updating metrics for this app and country, `hasPendingAdd` keeps the table polling even when every keyword already has a cached score.
   - The dashboard requests `view=table` for the visible row fields, full notes, status, and the selected app's rank. The default response includes ordered app IDs, all associated positions, expiry timestamps, and failure details.
8. Run background keyword work for misses:
   - full enrichment for `pendingItems`
     - enrichment is persisted per keyword as each worker finishes (progressive visibility on regular keyword polling).
   - order-only refresh for `orderRefreshKeywords`
   - if background enrichment throws, the failure write waits for a background queue slot. If SQLite times out waiting for another writer, the failure write returns to the queue after a short delay. It checks the original app and associations and records failures only for keywords that still need enrichment. Those keywords become available under **Refresh failed keywords**.
   - the add holds its keyword claims until background enrichment, order refresh, and any failure persistence settle. A matching delete can cancel a claim for the removed association.

### Dashboard keyword views

- The keyword table owns filters, sort, paging, and selection. Reads are scoped to the app instance, country, and requested view. A replacement request supersedes earlier results, errors, and loading updates.
- Keyword search applies the normalized text after a 300 ms pause in typing and starts on page 1. Reset filters cancels any pending search and applies the cleared filters immediately.
- When paging under the same filters and sort, the table keeps the displayed rows until the next result arrives. An activity indicator replaces the page label in the same space while the request is pending. Switching apps, filters, or sort clears the previous rows while the requested view loads. Row selection follows the displayed page.
- Page controls follow the table's page bounds while keyword writes, refreshes, or background sign-in checks are in progress.
- Add Keywords and Refresh failed keywords can run together for different keywords. The shared banner keeps showing progress while either request is pending, then shows the available result. Each action stays guarded against duplicate submission through sign-in and its resumed request.
- Background refresh, Force Refresh, and Refresh failed keywords show mixed results in one bold message. Successful updates appear in green, failures and error details in red, and skipped keywords in neutral text. Each count has a text label so the result is readable without color.
- Notes, favorites, and deletes share one scoped refresh path. The write uses the target captured before submission or confirmation. After it commits, the table fetches the latest filters and page for the affected app instance and country, superseding any older poll. Another app's rows and selection stay in place.
- The sidebar supplies an `instanceId` for each app record. The dashboard includes it in keyword reads and mutations, including retries after reauthentication. If the app was removed or re-added, the server returns `409 APP_CHANGED`. Requests without an instance ID capture the current record when the mutation starts. Delayed pipeline writes recheck that record at commit.
- Keyword pages supply an `associationId` for each row. Re-adding a keyword creates a new ID. Notes, favorites, delete confirmations, and selected refreshes use the displayed ID so delayed actions cannot affect the replacement row.
- The workspace opens one keyword detail dialog at a time. Top Apps and Position History each own their request and cancel it on close, replacement, or app switch. Position History also owns the chart and hover state.
- Context menus and confirmations dismiss on outside interaction or Escape. An outside mouse click applies a valid pending numeric filter edit. Escape closes the filter and discards the draft.

### Dashboard Keyword Delete (`DELETE /api/aso/keywords`)

- The worker removes matching associations and records their deletion IDs in the same transaction. A deletion without a row ID can cancel a pending add for a keyword that has no association yet.
- The response returns the committed `removedCount` and reports stale row selections in `skippedCount`.

## Flow B2: Dashboard Retry Failed Keywords (`POST /api/aso/keywords/retry-failed`)
1. Capture failed keyword associations for the selected app and country.
2. Retry the failed metric stage in batches of up to `100` keywords. Popularity failures fetch fresh popularity and rerun enrichment. Enrichment failures reuse saved popularity while it is fresh and fetch it again once it expires. A successful retry saves any newly fetched score with a fresh popularity expiry. The last complete metrics remain available until replacement metrics are ready.
3. Recover auth only when a failed stage needs live popularity. The server keeps the captured associations and progress across batches. If sign-in is in progress, the dashboard receives a one-use action reference for the result.
4. While sign-in is auto-starting or silently in progress, the dashboard shows the check in the shared banner when no keyword request is running. Interactive sign-in and sign-in failures show the auth dialog.
5. Recheck captured associations before committing metric and failure writes. Return aggregate `{ retriedCount, succeededCount, failedCount }` from the final persisted failure state for matching associations the pipeline retried. Report associations that changed or already recovered in `skippedCount`. `searchAdsUnavailable=true` identifies an HTTP `503` while fetching popularity.
6. Clear failed status for keywords that succeeded.
   - When Apple supplies ranks and a retry deadline for the missing count, save the ranks and keep the cached count, order expiry, and failure status. The user can retry with **Refresh failed keywords**.
7. The dashboard shows the retry action only when the current keyword list has failures. If no keywords need a retry, the dashboard reloads the list and shows **No keywords needed a retry.** If keywords were skipped, it explains why.

## Flow B3: Dashboard Keyword Favorites (`POST /api/aso/keywords/favorite`)
1. UI toggles the row heart control in the dedicated `Favorite` column.
2. Client sends `{ appId, country, keyword, associationId, isFavorite }`.
3. Server updates `app_keywords.is_favorite` for the exact `(appId, keyword, country)` association.
4. Favorite state is app-scoped: the same keyword associated to a different app keeps its own favorite state.

### Dashboard Keyword Notes (`PATCH /api/aso/keywords/notes`)
- Accepts `{ appId, country, keyword, associationId, notes }`. `notes` must be a string, including empty text to clear it. Notes and favorites return `409 KEYWORD_CHANGED` for a replaced or removed target and `404` for a missing association requested without a row ID.
- Stores text verbatim in `app_keywords.notes` for the exact app, normalized keyword, and country, including default and custom research apps.
- App-scoped paginated keyword reads return the complete `notes` value for every association, including pending and failed keywords.
- Keyword refresh and repeated association preserve notes; deleting the association removes them.
- After a successful note save, the dashboard updates a matching visible row and reloads the active page for the affected app. The replacement read supersedes any earlier poll so refreshed metrics and saved notes can appear together.

## Flow B4: Dashboard Force Refresh Selected Keywords

1. The keyword row context menu captures the current app instance, country, selected keywords, and association IDs for `POST /api/aso/keywords/force-refresh`.
2. The pipeline bypasses keyword freshness/cache-hit classification and always requests popularity from Apple Search Ads.
3. Every keyword with fresh popularity runs full enrichment, which fetches current result order and recomputes difficulty. Successful enrichment saves the refreshed row with a fresh popularity expiry. On failure, the last complete row remains available.
4. The response waits for the pipeline so the dashboard can reload affected rows and report success, failure, and skipped counts. Each keyword write checks that the selected association still exists and matches the original ID.
5. A live popularity request can enter shared dashboard recovery. After sign-in, the server repeats the original popularity request and checks that the selected associations still match before committing writes.
6. If keyword popularity remains unavailable with HTTP `503`, the response includes `searchAdsUnavailable=true` so the dashboard can explain the failure alongside its counts.

Each dashboard tab has a Force Refresh queue. After the active batch finishes, the tab takes up to 100 distinct waiting keywords from the next storefront in the queue, including all queued app associations for those keywords. New selections join the waiting queue and can fill batches that have yet to start. The server preserves the original app instance and association IDs and commits shared metrics only while at least one of the selected associations still matches. Sign-in resumes the active batch. The progress banner shows the active batch and waiting counts, and completion feedback covers the full sequence.

The dashboard server runs one selected force-refresh request at a time across tabs. Overlapping requests from separate tabs can return `409 FORCE_REFRESH_BUSY`. The per-keyword guard handles conflicts with adds and retries. Copy and Delete are available from the same menu during a refresh.

## Flow C0: Dashboard Primary App Setup
1. Plain `aso` starts the dashboard immediately; it does not block startup on a terminal-only Primary App ID prompt.
2. If Primary App ID is already configured (`--primary-app-id` save, env, or saved local value), dashboard setup is skipped unless a later API call proves that the configured ID is inaccessible for the current Apple Ads account.
3. If Primary App ID is missing, or if the dashboard receives `PRIMARY_APP_ID_RECONFIGURE_REQUIRED`, server starts a single-flight setup session and exposes its prompt state via `GET /api/aso/setup/status`.
4. The setup status includes the setup operation ID and each prompt's own ID. The dashboard sends `promptId` with the chosen Primary App ID through `POST /api/aso/setup/respond`.
5. A failed forced setup can be retried in forced mode. A successful setup persists the value through the same resolver used by the CLI and activates it for the current dashboard process. A background refresh blocked on app access restarts once with the corrected ID, including in manual mode. Otherwise, setup completion starts refresh if startup mode is selected.

## Flow C: Dashboard Reauthentication
1. A live popularity request can start or join a server-owned Apple sign-in. If a joined sign-in only renews cookies, the request can still use its one credential attempt if Apple rejects the renewed session. Cached metrics, public-data retries, and local edits can progress during sign-in.
2. The dashboard auth service exposes a single prompt session through `GET /api/aso/auth/status`. The browser reads status on mount and follows the matching operation until it finishes.
   - The server also accepts an explicit sign-in through `POST /api/aso/auth/start`. It uses a saved session first.
   - Sign-in computations and store operations run asynchronously. Cookie publication is atomic. A renewal that overlaps a newer sign-in uses the newer cookies.
3. The browser answers credentials, Keychain-save confirmation, 2FA method, trusted phone, or verification code through `POST /api/aso/auth/respond`. The server checks the active prompt ID and rejects stale answers. Keychain-save confirmation is preselected when available.
4. The server keeps each foreground action's original app, country, and keyword selection while sign-in is pending. The action response includes `operationId` and `actionResumeId`. The browser retains the action reference across reloads and uses the same action endpoint to follow any subsequent credential prompt and retrieve the original result. The action runs once. The server retains up to 32 completed results for five minutes after completion.
5. The popularity request runs again with API-scoped cookies after sign-in. Continued rejection ends the action and leaves the normal manual retry available.
6. The shared banner displays silent sign-in progress. The auth dialog shows requested input and sign-in errors. A result retrieved by action reference dismisses the superseded warning for that action's sign-in, including when some keywords failed.

## Dashboard database access

- Each keyword page request counts matching rows and reads the ordered page keys, row details, and associations in one SQLite snapshot.
- SQLite maintains the current rank on each keyword association when associations or stored rankings change. Existing databases backfill ranks once on upgrade. The page worker reads the stored rank for filtering and sorting, and loads details only for the selected keys.
- Numbered pages use offsets over the ordered keys, with a deterministic tie-breaker. The dashboard prepares the response JSON after releasing the read snapshot.
- Startup candidate discovery uses its own read connection. The query returns only the keyword and popularity of eligible rows. The worker holds that selection and hands the server one batch at a time. Page reads can complete during discovery, and both readers can see committed data while a writer waits for a shared SQLite file.
- The dashboard writer allows 32 queued writes and reserves eight of those slots for foreground work. Waiting foreground writes run ahead of background writes. Excess writes receive a retryable busy response. Failure records for already accepted keyword adds wait in submission order for background queue space. Writes keep their original app, country, and keyword arguments.
- Within a dashboard process, a pending add, retry, or selected refresh claims each country and normalized keyword it updates. Another such operation on any claimed key returns `409 KEYWORD_BUSY`. Independent keywords and local edits can proceed while Apple requests are pending.
- Keyword metrics, previous positions, and new history points commit together. The CLI and dashboard continue to share the same database in WAL mode.

## Flow D: Startup Background Refresh
1. Dashboard refresh settings are persisted in local ASO config:
   - `refreshMode="startup"` starts refresh after dashboard boot/setup.
   - `refreshMode="manual"` skips the automatic trigger; manual refresh uses the same execution path.
   - `includeResearchAppsInKeywordRefresh` controls whether research-associated keywords are eligible for popularity/difficulty refresh. Owned-app associations are always eligible.
2. Select eligible keywords with finite popularity where at least one is true:
   - popularity TTL is stale
   - one or more required keyword metrics are missing
   - order TTL is stale (owned-associated keywords only; research-only keywords do not use order staleness as a refresh trigger)
3. Run the shared keyword pipeline with one saved-session renewal and one credential sign-in allowance for the logical refresh. The refresh pauses before the next batch while a foreground mutation is active. Transient batch errors get one bounded retry, and active Apple retry deadlines defer their affected keywords.
   - When refreshing popularity and difficulty together, keep the previous metrics, ranks and expiry dates until enrichment succeeds. The table shows the saved difficulty even if the refresh fails. Rank-only updates remain independent.
4. Publish the run ID and state through `GET /api/aso/refresh-status`. A pending Apple sign-in shares its `authOperationId` with the browser. When Apple needs input, the browser opens the existing auth dialog. Saved credentials can complete the refresh with the browser closed.
5. Sign-in resumes the same batch in the same run. Persistent rejection ends the logical refresh and sets `requiresReauthentication=true`. Use `POST /api/aso/refresh/start` for a fresh explicit run. A stale auth resume receives `409 REFRESH_CHANGED`.
6. Submit `{ runId }` via `POST /api/aso/refresh/stop`. A stop for an older run receives `409 REFRESH_CHANGED`. A stop during candidate discovery prevents the first batch from starting. A stop during sign-in releases the refresh and prevents that batch from replaying. An already active batch can finish at the next batch boundary.
7. An inaccessible Primary App ID ends the run with `PRIMARY_APP_ID_RECONFIGURE_REQUIRED`. The browser opens setup. Saving the replacement starts one new run with the original recovery allowance.

## Flow E: App Doc Hydration
- `GET /api/apps` (cached sidebar list):
  - ensure default research app exists.
  - return cached `owned_apps` rows, ratings for the hydration country, and app keyword timestamps from one SQLite snapshot.
  - one sidebar owner accepts the latest successful list, validates the saved selection, and opens the cached keyword page as soon as a list is available. It selects Research when the saved app is missing.
- `GET /api/apps/metadata` (background sidebar hydration):
  - the dashboard requests stale owned-app metadata after accepting the cached sidebar. App switching and local edits stay available during the refresh.
  - refresh owned rows when their ratings exceed `ASO_OWNED_APP_DOC_REFRESH_MAX_AGE_HOURS` (default `24`) using localized app-page `serialized-server-data` JSON. Overlapping sidebar refreshes share one batch and each app instance shares one lookup, including manual adds. At most four lookups run at once.
  - apply each result only to the app record captured before the Apple lookup. Failed lookups keep their cached data. The browser merges metadata by app instance and fetch timestamp, preserving newer metadata if an older cached snapshot arrives later.
- `GET /api/aso/top-apps`: read ordered IDs from keyword; when keyword order TTL is stale, refresh order first without changing the keyword `updated_at`, then return competitor docs and hydrate missing/expired competitor docs.
- `GET /api/aso/apps`: competitor-doc endpoint for requested IDs (`aso_apps` only), hydrate missing/expired competitor docs (or force with `refresh=true`).
- `GET /api/aso/apps/search`: return primary search documents in resolved order; when order resolution fails, return retained documents in their source sequence, or an ordinary empty list if none remain.
  - Numeric terms use direct app metadata lookup for the requested country instead of keyword search, returning the app name and artwork. Missing or failed lookups retain an ID-only candidate so the app can still be added.

## Flow E1: Top-App Market Metrics
- `GET /api/aso/top-apps` reads Sensor Tower metrics only after the displayed top-app documents have been resolved; no startup or background flow reads or refreshes this cache.
- Cache entries are global by numeric iOS app ID and remain fresh for seven days. Only displayed IDs with missing or expired entries are sent to Sensor Tower in one batch.
- The server maps the unordered response by app ID, persists complete successful metrics, and adds the worldwide last-month download and revenue display strings to the dashboard response.
- These metrics are best-effort: a rate-limited batch gets one bounded retry, terminal failures are reported diagnostically, and the dashboard uses its missing-value fallback when data is unavailable.
- If refresh fails, an expired cached value remains the response fallback and its timestamp is not advanced, so the next Top Apps opening retries it.

## Flow E2: Dashboard Add Apps
1. User opens add-app dialog and types a search term.
2. UI debounces search requests and calls `GET /api/aso/apps/search`.
3. UI always prepends a research candidate row (`Research: <typed text>`) so the typed value can be added as a research app even when Apple search has no app hits.
4. UI allows multi-select across search results and submits one `POST /api/apps` per selected entry (`type="app"` or `type="research"`).
   - Adding the same numeric App Store ID reuses the existing record. An Apple lookup updates only the record that started it, and an add returns `409 APP_CHANGED` if that record was removed during hydration.
5. After submission, the sidebar reloads the cached list. It selects the latest successfully added app when the selection has stayed put throughout the request. A switch away and back counts as a selection change. Failed items remain selected for retry if the add dialog is still open.

## Flow E3: Dashboard Delete Apps
1. User right-clicks a sidebar app row (owned apps + non-default research apps) and chooses `Delete`.
2. UI asks for confirmation before sending `DELETE /api/apps` with `{ appId }`.
3. Server rejects deletion for the default research app (`id="research"`).
4. Server checks the app instance and deletes the app, country ratings, keyword associations, and rank history across all countries in one transaction. Re-adding the same ID creates a new instance.
5. The sidebar reloads the app list and keeps the user's current selection if it still exists. If the selected app was removed, it falls back to Research and the keyword table loads that app's view.

## Rank Delta Contract
- `app_keywords.previous_position` stores prior rank per `(app, keyword, country)`.
- Before keyword overwrite, previous positions are updated from existing `ordered_app_ids`.
- `app_keyword_position_history` stores append-only rank snapshots per `(app, keyword, country, captured_at)` whenever fresh keyword order is persisted.
- Position history retention is `90` days, pruned at most once per day via write-path metadata watermarking.
- Consumers compute current rank from latest `orderedAppIds` and compare against `previous_position`.
- Dashboard history reads use `GET /api/aso/keywords/history?appId=...&keyword=...&country=US` and return time-ordered points with non-null positions only.

## Guardrails
- Country must be `US`.
- Keyword limit is `100`.
- Dashboard requests have no built-in network authentication. Non-loopback binding emits a startup warning and is supported only on trusted private networks or behind an authenticated reverse proxy; the dashboard port must not be published directly to the internet.
- Dashboard JSON request payloads are capped at `1 MiB`.
- Dashboard paginated keyword reads use app-scoped SQL joins so keyword rows are filtered/sorted in storage before page slicing.
- The sidebar uses the most recent successful app-list request. If a reload after startup refresh fails, the initial app list can still populate the sidebar and restore the saved selection.
- In dashboard research workspace, `Rank` and `Change` columns remain hidden; `Updated` stays visible.
- Dashboard keyword sort is global (`localStorage`) across apps. On startup, restore the last valid sort; fallback to `Updated` descending (newest first) when missing/invalid or when the selected sort column is unavailable in the current workspace.
- Dashboard filters (`minPopularity`, `maxDifficulty`, `brand`, `favorite`, `minRank`, `maxRank`) persist via `localStorage` across browser refresh and dashboard restarts; keyword text search always resets on startup.
- Popularity and Difficulty each save one custom integer from 0 to 100 in the same browser storage. The inline field at the top of each menu shows the saved number or a `Custom Value` placeholder. Clicking a saved number applies it and keeps the field open for editing. Enter and outside clicks apply valid edits and close the menu. Esc discards the edit. Entering a preset applies it and keeps the custom value. Reset filters clears the applied thresholds and keeps the saved custom options.
- Dashboard refresh settings persist in local ASO config and are exposed via `GET /api/dashboard/settings` and `PATCH /api/dashboard/settings`.
- `GET /api/dashboard/version` returns the running package version, latest known npm version (nullable), update availability, and the same global npm update command as the CLI. Both surfaces share the 24-hour local version cache, 3-second registry timeout, version comparison, and single-flight registry requests. Failed checks retain a previously known version and never block dashboard startup.
- The dashboard checks package updates on mount and hourly while open. A newer version exposes persistent update guidance with command copying and instructions to restart the CLI process; installation remains a terminal action on the host running ASO CLI.
- Copy events inside the package update dialog retain native browser behavior even when dashboard keywords are selected, including manual copying after clipboard access fails.
- Dashboard keyword table shortcuts: `Cmd/Ctrl+A` selects all visible keywords, `Cmd/Ctrl+C` copies selected visible keywords as comma-separated text, `Cmd/Ctrl+V` pastes clipboard text into the add-keywords input when focus is outside editable fields, and `Delete`/`Backspace` opens the delete confirmation for selected visible keywords when focus is outside editable fields.
- Sidebar app rows treat click targets consistently: clicking row text/icon content selects the app, while explicit app-ID copy controls keep copy behavior and do not trigger app switching.
- Sidebar app rows support right-click app actions; delete is available for owned apps and non-default research apps only.
- Research section in the sidebar can be collapsed/expanded from its section header toggle.
- Dashboard first-run onboarding highlights:
  - highlight the add-keywords input until the user successfully adds at least one keyword.
  - highlight the add-app button until the user has at least one non-default app (`id !== "research"`), including research apps created by user.
  - state is derived from local DB-backed `/api/apps` data (`lastKeywordAddedAt` and app list) and reappears if user removes all added apps/keywords.
- App-doc backend requests are chunked to max `50` IDs.
- In ASO research, a `keyword` is a search term candidate and may be a long-tail phrase, not only a single word.
- In App Store metadata fields, keywords are comma-separated terms under a `100`-character limit.
- Keyword inclusion/difficulty matching is per localization; terms are not mixed across different localizations of the same app.

## Flow F: MCP ASO Evaluate Keywords (`aso_evaluate_keywords`)
1. Read required `keywords` input.
2. Treat each input as a search term candidate (single-word or long-tail phrase), then split comma-separated entries, normalize (`trim + lowercase`), and dedupe valid candidates.
3. Return an MCP error when provided keyword count is greater than `100`.
4. Execute `aso keywords "<comma-separated-keywords>" --stdout --min-popularity <resolvedMin> --max-difficulty <resolvedMax> [--app-id <appId>]`.
   - When `excludeExisting=true`, include `--exclude-existing`.
5. Parse CLI output envelope and return a compact JSON array derived from accepted `items`.
6. MCP does not write directly; association writes are owned by the CLI command path from step 4.

Accepted row fields:
- `keyword`: normalized keyword phrase.
- `popularity`: Apple Search Ads popularity score (higher is better).
- `difficulty`: keyword competition difficulty score (lower is better).
- `minDifficultyScore`: lowest visibility score among the top 5 search results for the keyword.
- `isBrandKeyword`: `true` when classified as brand keyword, otherwise `false`.

## Flow G: CLI Auth-Only (`aso auth`)
1. Try reusing cached Apple session cookies first (non-interactive validation).
2. A renewed session is reusable when it contains cookies scoped to the Search Ads API. Save the renewed session and exit.
3. If cached session is invalid:
   - Use saved credentials when macOS Keychain is available.
   - Prompt for missing credentials or a replacement after Apple explicitly rejects the saved password. Account setup errors preserve saved credentials. Offer to remember credentials when macOS Keychain is available.
4. Complete Apple login and any required 2FA. Check that the resulting session has cookies scoped to the Search Ads API before saving it and reporting success.
5. Exit without dashboard startup, keyword fetch, or Primary App ID resolution.
6. This uses the same auth service that powers dashboard browser prompts; only the prompt transport differs.

2FA fallback behavior:
- If `noTrustedDevices=true` and exactly one trusted phone exists, treat code delivery as already triggered and prompt only for code.
- If `noTrustedDevices=true` and multiple trusted phones exist, prompt user to choose the phone before requesting code.
- Otherwise, default to trusted-device flow with optional SMS/phone selection.

## Flow H: Credential Reset (`aso reset-credentials`)
1. Attempt both removals, covering macOS Keychain credentials and local Apple Ads cookies.
2. An empty store counts as cleared. A removal failure names the affected store and exits with a nonzero status. The command can be repeated after a partial reset.

## Prompt / TTY Contract
- Shared services emit structured setup/auth prompts instead of hard-coding surface-specific UX.
- CLI fulfills those prompts through an interactive terminal (`stdin` + `stdout` TTY).
- Dashboard fulfills those prompts through local prompt-session APIs and browser modals.
- When prompt-required auth runs in a non-interactive surface with no prompt handler (for example `--stdout`), auth fails with explicit actionable guidance.
- `aso keywords --stdout` keeps machine-friendly behavior: JSON-only stdout (success envelope or failure envelope), silent session renewal and saved-credential sign-in, and zero interactive prompts.
