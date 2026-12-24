# ASO Error Handling Model

## Goal

Define failure boundaries, retry rules, and recovery behavior across CLI, dashboard API, and ASO services.

## Failure Boundaries

- CLI popularity stage (`cli/services/keywords/aso-popularity-service.ts`) handles Search Ads auth/session and popularity failures.
- Dashboard error mapping is centralized in `cli/domain/errors/dashboard-errors.ts` and consumed by both server (`cli/dashboard-server/server.ts`) and UI (`cli/dashboard-ui/app-helpers.ts`).
- Enrichment services (`cli/services/cache-api/services/aso-enrichment-service.ts`, `cli/services/cache-api/services/aso-apple-client.ts`) handle App Store fetch failures and fallback behavior.
- Dashboard keyword/app-doc route handlers are split under `cli/dashboard-server/routes/*`, while auth state and HTTP utilities are isolated in `cli/dashboard-server/auth-state.ts` and `cli/dashboard-server/http-utils.ts`.
- Keyword workflows return typed validation and sign-in outcomes with the details needed to resume the original action. HTTP handlers translate those results into the dashboard API response. The dispatcher maps exceptions from request handling to public errors and reports them once with the request's method and path.
- Shared services emit setup and auth prompts. The CLI handles them in the terminal. Dashboard auth and setup use the same prompt response validation and session lifecycle.

## Dashboard Error Codes

- `INVALID_REQUEST`
- `PAYLOAD_TOO_LARGE`
- `AUTH_REQUIRED`
- `AUTH_IN_PROGRESS` (409) includes the sign-in operation and foreground action references
- `AUTH_RECOVERY_FAILED` (401) when the action has exhausted its sign-in allowance
- `TTY_REQUIRED`
- `PRIMARY_APP_ID_RECONFIGURE_REQUIRED`
- `AUTHORIZATION_FAILED`
- `RATE_LIMITED`
- `DASHBOARD_DB_BUSY` (503) when a dashboard request reaches the database queue limit or SQLite times out waiting for a lock
- `REQUEST_TIMEOUT`
- `NETWORK_ERROR`
- `NOT_FOUND`
- `APP_CHANGED` (409) when the dashboard action targets a deleted or replaced app record
- `KEYWORD_CHANGED` (409) when a note or favorite save targets a deleted or replaced keyword association
- `KEYWORD_BUSY` (409) when an add, retry, or selected refresh overlaps a keyword already being updated by one of those operations in the same dashboard process
- `FORCE_REFRESH_BUSY` (409) when another selected force refresh is already running in the dashboard process
- `PROMPT_CHANGED` (409) when an auth or setup answer targets an earlier prompt
- `INVALID_PROMPT_RESPONSE` (400) when the payload does not match the active prompt
- `REFRESH_CHANGED` (409) when a stop targets a different run or a client sends a stale auth resume
- `RETRY_CHANGED` (409) when a foreground action reference is invalid or expired, or an existing failed-keyword retry ID has already been used
- `INTERNAL_ERROR`

## Retry Policy

- Shared resilience config lives in `cli/shared/aso-resilience.ts` (env defaults/parsing centralized in `cli/shared/aso-env.ts`).
- Popularity and App Store fetches use bounded retries for transient responses and network errors (default: 2 total attempts). Popularity also retries `KWS_NO_ORG_CONTENT_PROVIDERS`.
- Search Ads popularity, App Store requests, and Apple auth honor valid `Retry-After` on `429` and `503`. The deadline takes effect immediately in the receiving process, even while the dashboard writer is busy. The writer waits for queue capacity to save it in SQLite so other processes can honor it too. Deadlines are scoped to the popularity endpoint or to individual App Store and auth hosts. A deadline beyond the configured in-request wait budget returns a retryable failure with a retry time. The local backoff cap applies to calculated delays.
- Auth records cooldowns against the host that returned the response and checks each redirect destination before sending. Required auth requests surface the deadline immediately unless legacy sign-in can retry within its wait budget.
- An exhausted popularity batch returning `429` or a response with an active retry deadline records retryable failures without individual requests. Otherwise individual isolation requests run once each. A `429` or active retry deadline during isolation keeps completed successes and defers the remaining keywords with zero attempts.
- A popularity response ending at a recognized Apple sign-in URL triggers recovery, including a successful HTTP response containing the sign-in page. After an exhausted `503` without a deadline, the service probes App Ads through its redirects. Confirmed sign-in triggers recovery. An inconclusive probe keeps the upstream failure unless a saved-session renewal establishes usable popularity access.
- Keyword operations recover once through saved-session renewal and once through a credential sign-in sequence as needed. A shared cookie renewal leaves the credential attempt available. Replays use cookies scoped to the original popularity URL. Persistent rejection ends the operation before further isolation or batch work. Known Primary App ID access errors follow setup. An active `429` or `503` deadline from popularity or cookie renewal defers work before credential lookup or prompts, including when a replay joins an in-progress renewal after Apple rejects the renewed cookies.
- Enrichment applies one bounded retry/backoff cycle for competitive keywords when top-5 difficulty docs are incomplete (`reasonCode=INSUFFICIENT_DOCS` when still unresolved).
- When a required app document is still incomplete after cache and lookup fallbacks, enrichment preserves the upstream retry deadline and skips repeated lookups for that app in the current attempt.
- When search fallback fails, enrichment preserves an active retry deadline from either search source.
- Enrichment applies a short in-process cooldown for top-app IDs that still return incomplete lookup docs, so nearby keywords do not repeat the same expensive lookup loop immediately.
- App-doc hydration falls back to country-specific iTunes Lookup for unavailable, malformed, or incomplete App Store lookup results. Search-identified Arcade apps use iTunes directly and never fall back to primary App Store lookup.
- Background refresh retries transient batch errors once. When a keyword is deferred by an Apple retry deadline, the run pauses and retries only the deferred keywords in that batch. Deferred keywords stay pending while waiting, and Stop cancels the wait. Terminal outcomes count per keyword. Auth-required errors end the current run and stop remaining batches.
- When Apple returns usable ranks without a result count, background refresh updates the ranks and retains the cached count. If Apple supplies a retry deadline for the missing count, the keyword stays pending until background refresh retries it. If the rank refresh fails, the keyword keeps its cached difficulty score and can be retried from the dashboard. A newer successful order refresh takes precedence over an in-flight background request.
- A successful rank-only refresh clears the order failure and preserves saved failures for other metrics. A manual retry that receives usable ranks and an Apple retry deadline for the missing count saves the ranks, keeps the cached count and order expiry, and leaves the keyword failed for the next manual retry.
- The dashboard server shares active sign-in across keyword actions and background refresh. A foreground action reference can retrieve the original workflow's result across reload without running the mutation again. Background refresh keeps the same run during sign-in and stops on terminal rejection.
- `keywordPipelineService` isolates terminal failures per keyword and stores normalized failure metadata in `aso_keyword_failures` via `keywordWriteRepository` (single write owner).

## Recovery Behavior

- Dashboard Add, Retry Failed, and Force Refresh keep their captured app, country, and keyword associations during sign-in. After sign-in the server replays the popularity request and applies the existing app and association checks before writes. A foreground action releases its slot on terminal auth failure so the user can retry it.
- Cached adds and retry stages with fresh popularity can proceed while sign-in is active.
- Startup and manual background refresh expose a pending auth operation in status. A browser shows any requested prompt. Stop prevents replay of the stopped run. A later explicit refresh gets a new allowance.
- An inaccessible Primary App ID returns `PRIMARY_APP_ID_RECONFIGURE_REQUIRED` for foreground keyword actions and appears in background refresh status. The dashboard opens the existing setup flow. Saving an accessible ID restarts the affected background refresh once.
- When popularity or enrichment fails, the dashboard keeps the last saved metrics and their expiry dates. A keyword with no previous row keeps any initial popularity saved before enrichment. Failed keywords remain available for retry even when they have a difficulty score.
- Stage-2 enrichment writes are per-keyword progressive: successful keywords are visible in cache/UI polling as soon as that keyword finishes, while other keywords continue running.
- For `appCount >= 5`, enrichment does not persist fallback `difficultyScore=1` when top-5 docs are incomplete; it records a retryable enrichment failure instead.
- If dashboard background stage-2 enrichment throws, the write that records `enrichment` failures in `aso_keyword_failures` waits for queue capacity and requeues after a SQLite busy timeout. It records failures for still-matching associations with incomplete enrichment. Queue saturation and lock contention are recorded as retryable, and the affected keywords become available under **Refresh failed keywords**.
- Dashboard retry-failed counts come from the final persisted failure state for still-matching keyword associations the pipeline retried. `succeededCount + failedCount = retriedCount`. Associations that changed or already recovered are counted in `skippedCount`.
- Top-app and competitor app-doc hydration (`/api/aso/top-apps`, `/api/aso/apps`):
  - Missing/expired competitor docs trigger backend fetch.
  - On hydration failure, return available cached competitor data when possible.
- Owned app list hydration (`/api/apps`):
  - Stale owned rows trigger localized app-page fetch.
  - On hydration failure, keep cached owned row and continue serving `/api/apps`.
- Dashboard app search (`GET /api/aso/apps/search`):
  - Empty search terms return an empty list.
  - If order resolution fails but search documents remain usable, return them in their source sequence.
  - Unusable search results return an empty list without an operational warning.
  - If search-order lookup fails, numeric app-id input can still hydrate via direct lookup.
  - If final hydration fails, return `NETWORK_ERROR`.
- CLI keyword fetch:
  - Returns `{ items, failedKeywords, filteredOut }` for partial success.
  - Exits with an actionable error when auth recovery is exhausted or every evaluated keyword fails.
- `aso reset-credentials` attempts both stores. Empty stores succeed. Any deletion failure names the affected stores and exits nonzero.
- `aso auth`:
  - Attempts cached-session reuse before full credential login.
  - Requires cookies scoped to the Search Ads API before saving a credential session and reporting success.
  - Reuses saved credentials from macOS Keychain. Explicit invalid-password responses allow replacement. Account setup errors preserve the saved credentials.
  - Non-interactive commands return terminal sign-in guidance when Apple requires credentials or 2FA. Browser prompt handlers can answer the same challenges.
  - Keychain write failures are logged as warnings. A successful sign-in still saves the refreshed session.
- Plain `aso`:
  - Starts dashboard even when Primary App ID is missing.
  - Recovers missing Primary App ID through dashboard setup state instead of requiring an immediate terminal prompt.

## Database access failures

The CLI and dashboard check for denied write access to the configured database or its parent directory after a SQLite access failure. Confirmed permission problems produce local guidance with the resolved path and `ASO_DB_PATH`. Dashboard API responses omit the local path. The dashboard prints the guidance to its terminal once per session, whether startup or a later request hits the failure first; the browser shows the action's generic error. These failures skip Bugsnag, including when dashboard requests retry database startup. A failed Primary App ID save stops the CLI before dashboard launch. The `--stdout` contract still returns a single `CLI_RUNTIME_ERROR` envelope. Unexpected read-only errors on writable stores and lock contention remain reportable.

## Repeated Bugsnag reports

The CLI and dashboard server send the first matching report per app version and local home directory. A new version starts with an empty reporting history.

| Signal | Repeat policy |
| --- | --- |
| Terminal Apple throttling, server errors, recognized network failures and fully retryable keyword batches | Group for 15 minutes by surface, operation, provider and failure details. Keyword groups distinguish affected stages and the set of HTTP statuses, independent of batch size. |
| Recovered App Store contract changes and unavailable optional localizations with a known drift kind | Sample once per 24 hours per operation, drift kind, recovery outcome and status. |
| Unknown authentication responses, unexpected page identity, unresolved drift, mixed retryable and non-retryable batches, and internal errors | No cross-run suppression. The existing in-process Apple anomaly rules still apply. |

The next matching report after a window closes carries `deduped_count` for skipped reports and `dedupeWindowMs`. There is no timer or separate summary event. These counts cover only reports that reached the delivery callback. If no matching error recurs, there is no follow-up notification. The local counter store at `~/.aso/bugsnag-noise.sqlite` contains only hashes, timestamps and counts. Writes prune records older than seven days. If the store is unavailable, reporting continues without deduplication.

For release triage, filter production events by the published app version and review older versions separately. Compare the number of affected installations where available, the repeat counts and the failure stages. Raw event totals across versions with different sampling rules can be misleading.

## Observability

- Apple HTTP calls carry trace context.
- Bugsnag Apple metadata includes the latest `3` redacted Apple HTTP calls plus up to `3` latest non-success calls when they have already rotated out of that `3`-call window.
- Apple contract-drift reporting is centralized: every genuine Apple response-shape/flow change emits a Bugsnag event classified as `apple_contract_change`, including drift recovered by fallback. Events carry sanitized endpoint + expected-vs-actual metadata, `driftKind`, `recoveryOutcome`, `fallbackSource`, and operation-level terminality.
- App Store search, localized app pages, and app lookup validate final and canonical page identity before mapping response data. Wrong resource, storefront, or search-term responses are reported as `upstream_unexpected_content`, independently of `apple_contract_change`; metadata includes sanitized requested/final/canonical URLs and a bounded structural summary. Missing final-URL evidence is recorded as null, and missing identity evidence leaves normal schema validation in place. Slug redirects and localized languages do not invalidate a matching app identity. Existing fallbacks and optional-localization behavior remain in effect.
- Unexpected-content reporting uses the same 15-minute anomaly deduplication as contract drift, separated by classification and recovery outcome.
- Contract-drift reporting covers all Apple API surfaces used by ASO runtime:
  - Apple auth/session bootstrap and 2FA flow
  - Search Ads popularity endpoint
  - App Store search page parsing
  - MZSearch order payload parsing
  - App lookup payload parsing
  - Localized app-page `serialized-server-data` parsing (title/subtitle/rating/ratingCount)
- A missing search-page `nextPage` is an expected partial-response fallback, not contract drift; usable primary lockups and their order are retained while unseen MZSearch IDs extend the primary prefix and supply the complete count. Other malformed or missing search-page structures remain reportable.
- `nextPage` tail IDs do not make a missing or malformed leading search shelf usable. In that case, usable documents are retained while MZSearch supplies the complete order and count.
- Search-page contract drift is evaluated only for organic app-bearing rows the runtime consumes. `AppSearchResult/content` and `AppEventSearchResult/appEvent` both represent one app slot and are deduplicated by app ID. Explicit ads, editorial, bundle, and unknown result types are ignored rather than reported, retained, or allowed to invalidate usable order.
- Structurally valid empty search results are expected results, not drift. Missing/malformed shelves, lockups, present `nextPage.results`, MZSearch bubbles/results, and popularity payloads remain reportable while usable entries are retained.
- App lookup `404`, `itemNotAvailable` plist, and `unsupported_product_page` responses are endpoint-specific unavailable results: they are not drift, but still allow iTunes Lookup recovery. If iTunes also has no document, the ID remains unresolved. Other malformed successful app-lookup payloads are reported after the iTunes Lookup fallback outcome is known. Known Arcade apps bypass primary lookup; failed or incomplete iTunes responses remain subject to existing HTTP retries and missing-document handling, without trying primary lookup.
- An empty MZSearch fallback contradicting non-empty primary order/documents is reported as contract drift and leaves count unresolved; empty MZSearch resolves to zero only when primary also contains no apps.
- The Apple trace reporter deduplicates contract drift within one process for 15 minutes per signature (`provider + operation + endpoint + drift kind + status bucket + recovery outcome`). A recovered occurrence cannot suppress a later terminal occurrence. The [cross-run rules](#repeated-bugsnag-reports) apply after this check.
- Transport failures (`429`, `5xx`, timeout, and network failures) never enter the contract-drift reporter. Recovered source failures remain silent; when required enrichment fields remain unresolved, the final source error is retained through persisted keyword-failure metadata. If every requested keyword ends in a retryable upstream failure, the terminal aggregate is classified separately as an upstream failure. Order-only refreshes can still return usable partial data without advancing freshness when both order fields are unresolved.
- Bugsnag redaction is centralized at SDK startup via global `redactedKeys` and `onError` sanitization before event delivery (including nested metadata and keychain command-arg payloads such as `spawnargs` values after `-w`).
- Runtime telemetry startup resolves Bugsnag API key in this order: explicit runtime option, runtime `BUGSNAG_API_KEY`, then packaged fallback key injected in release CI from GitHub Secret `BUGSNAG_API_KEY`; startup is skipped with a warning only when all are missing.
- Runtime telemetry startup resolves PostHog settings before shared init: API key from `ASO_POSTHOG_API_KEY` (or packaged fallback when unset) plus optional `ASO_POSTHOG_HOST` override; `posthog-shared` passes host only when explicitly provided and otherwise relies on the PostHog SDK default host, and initialization is skipped in development mode.
- CLI usage tracking persists a stable PostHog `distinctId` in `~/.aso/config.json` (`userId`) and emits `cli_started` with `$set_once.first_seen_at` plus `$set.last_seen_at/cli_version/node_version` on each process start.
- CLI process exit paths explicitly call PostHog shutdown before exiting so short-lived command runs flush queued analytics events.
- Release pipeline pins its npm toolchain to a Node-compatible version and enforces packaged-key integrity by requiring the secret, replacing exactly one source placeholder, and failing if placeholder text remains in built artifacts.
- Dashboard Bugsnag startup captures frontend runtime failures with browser session tracking and `request`/`navigation` breadcrumbs; it does not manually report dashboard API failures.
- The local dashboard server is the sole reporting owner for dashboard API, Apple, database, and upstream failures, preventing the browser from echoing the same failure. It reports failures with structured metadata (path, phase, counts).
- Dashboard server suppresses debug request/response logging for `GET` API routes to reduce dashboard poll noise; mutation (`POST`/`DELETE`) debug logging remains enabled.
- Apple debug logging emphasizes compact derived-stage summaries (source mode + result counts for order/enrichment/app-lookup) instead of raw full response payload dumps.
- Failed Apple Ads saved-session renewal logs its mode, failed step, elapsed time, and available error code or HTTP status via the existing debug logger. The entry excludes raw errors, response bodies, and cookies.
- Bugsnag reporting uses an actionability allowlist:
  - reports internal bugs, all genuine Apple contract-change signals, unexpected App Store content, and terminal upstream failures
  - suppresses expected flow/validation noise (`4xx`, validation issues)
  - suppresses known user-fault noise such as invalid credentials and malformed CLI input
- CLI telemetry suppresses expected setup/auth outcomes (reauthentication required, missing/inaccessible Primary App ID, interactive-TTY requirements), all-keyword `4xx` failures, unsupported Node runtimes, and closed stdout/stderr pipes.
- Transient Apple auth responses (`429`/`5xx`) are reported once as terminal upstream failures rather than both upstream failures and contract drift.
- Apple auth `401` responses carrying Apple service code `-20101` are classified as `invalid_credentials` (`user_fault`) instead of contract drift.
- Apple auth responses carrying the known `itctx` account-access condition are classified as `account_setup_required` (`expected_flow`), do not attempt legacy fallback, and are not reported as contract drift.
- Automatic legacy auth fallback is limited to unknown, non-transient SRP exchange response/challenge failures before sign-in is accepted. HTTP 200/409 completion moves 2FA and session bootstrap outside the fallback boundary; their errors propagate unchanged. Transport/internal failures and HTTP 429/5xx do not restart login through legacy auth. Explicit legacy mode remains available.
- Unknown auth responses that propagate are reported once by the outer CLI/server boundary. SIRP drift is reported manually only when legacy fallback recovers it or replaces it with a different failure.
- Apple 2FA challenge payloads with service code `-28248` (verification code delivery unavailable) are classified as verification-delivery `user_fault` instead of contract drift.
- Apple HTTP trace metadata attached to Bugsnag is size-bounded (string/array/object/depth truncation) so contract-drift events retain actionable metadata instead of being dropped for oversized payloads.
- Keyword batch failure telemetry preserves every terminal status code, retryability and counts by stage. The five-item keyword preview stays in the local error. Status-based suppression applies only when every failure is a confirmed non-retryable `4xx`.
- MCP parse-json shape drift (`MCP expected JSON output from aso keywords`) is classified as `user_fault` and suppressed.
- Unsupported-country requests use a typed validation error and are suppressed as user input rather than reported as bugs.
- MCP reports runtime/transport/parse-contract failures; non-zero child CLI exits are suppressed by default.
- Background refresh status includes per-keyword counters and `retryAt` (Unix milliseconds) while the run is waiting for Apple.
- Startup refresh can be restarted explicitly from the dashboard after recovery (`POST /api/aso/refresh/start`).
- CLI ASO retry/fallback diagnostics (auth, popularity, and enrichment fallback traces) are logged at `debug`; user-facing flows should surface terminal outcomes and actionable prompts/errors instead of intermediate warning noise.

## Request Payload Limits

- Dashboard JSON request bodies are capped at `1 MiB`.
- Requests above this limit return `413` with `errorCode="PAYLOAD_TOO_LARGE"`.

## Auth Persistence Contract

- Cookie persistence is atomic (temp file + rename).
- Cookie persistence/load prunes expired cookies.
- Popularity requests select cookies by domain, path, and security for the exact URL on every attempt.

## Design Choice

Prefer partial progress when safe (preserve useful local data), but fail explicitly for auth/contract errors so automation clients can recover deterministically.
