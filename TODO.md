# Dashboard performance and correctness

Keep the dashboard usable during startup, Apple sign-in, refresh, and saves. Keep the existing action guards during the performance changes. Narrow each guard once the affected actions have passed the overlap tests below. Each numbered item is intended to be picked up separately.

## Findings from the investigation

The baseline used the dashboard handlers and a synthetic SQLite database on `main` at `876951d`. The 50,000-keyword fixture associated each keyword with a research app and an owned app and stored 200 ranked app IDs per keyword. Server timings include response serialization.

Item 01 adds a repeatable offline benchmark and a deferred-response regression scenario. Use `npm run dashboard:perf` to measure the same cases before and after later items. [Benchmark instructions](scripts/README.md#dashboard-performance-baseline)

| Path | Observed result |
| --- | --- |
| Startup refresh candidate selection | 278 ms with 10,000 keywords and 1.36 s with 50,000. Zero keywords were eligible for refresh in either run. |
| Research pagination | At 10,000 keywords, the first and last pages took 47 ms and 526 ms median. At 50,000, they took 192 ms and 2.61 s median. A 100-row response was roughly 304 KB. |
| Owned-app rank filter and sort | At 50,000 keywords, the first filtered page took 1.11 s median. The query plan showed repeated `json_each` scans and a temporary sort. |
| Browser page switching | With 50,000 keywords, headless Chromium showed the new rows in 303–347 ms across pages 2–6. The request took 242–274 ms. The run recorded zero browser main-thread tasks over 50 ms. |
| Apple sign-in proof | Three synthetic 18-bit challenges took 91 ms to 1.45 s in the production proof loop without yielding to the server event loop. Live Apple sign-in and Keychain timing remain unmeasured. |

Code review also found a startup dependency on Apple app metadata, stale results that can overwrite another view, and a metadata upsert that can recreate a deleted app. The table calls out those paths alongside the measured bottlenecks.

### Repeatable baseline from item 01

An offline Chromium run on macOS arm64 with Node 22.23.2 completed three samples per fixture size. At 50,000 keywords, the first usable view arrived 1.70 s after server bind with zero eligible keywords and 1.90 s with all 50,000 eligible. The research last page took 2.89 s median and a concurrent `/health` request took up to 3.11 s. The owned-app rank-filtered page took 1.22 s median, and Next showed the new rows in 269 ms median across its three runs.

The slowest of nine simulated reauthentication runs delayed `/health` by 2.05 s. While the responses were deliberately held during refresh and reauthentication, the browser accepted input and app selection. After reauthentication, the pending add landed in the originally selected app. The deferred favorite test reproduced a different problem where the earlier app's rows replaced the current app's rows after the save completed.

### Reauthentication after item 02

Across nine simulated sign-ins, the longest `/health` request during the proof phase fell from 2.05 s to 22.2 ms. At 50,000 keywords, one proof phase took 1.00 s and every health request in that fixture's proof runs finished within 3.6 ms. Proof attempts vary with the challenge timestamp. The follow-up run used fresh loopback connections and let the app-switch page request finish before releasing the proof challenge.

With Keychain held open in the fixture, the server continued to report sign-in status and serve cached keyword pages. A second sign-in was rejected and the original add resumed exactly once, in the original app. At 50,000 keywords, the cached-row query itself could still delay `/health` by about 400 ms. Item 03 moves that SQLite work off the request thread. Item 05 covers the query cost.

### Database work after item 03

Three offline Chromium samples with 50,000 keywords compared item 03 with the item 02 measurements on the same machine.

| Measurement | After item 02 | After item 03 |
| --- | ---: | ---: |
| First usable view with 50,000 refresh candidates, median | 2.27 s | 0.49 s |
| Slowest `/health` response during that startup | 1.85 s | 3.6 ms |
| Last research page response, median | 3.68 s | 2.90 s |
| Slowest `/health` response during that page read | 4.12 s | 3.2 ms |

The contention scenario held a write lock in a separate process. During the wait, the server served a keyword page and answered `/health` within 8.1 ms. Releasing the lock let the note save commit to the requested app, while the other process's change remained on its own app. A regression test also commits edits between the page's first and later queries and checks that its rows, counts, and associations all come from the same snapshot. Item 04 addresses discovery. Item 05 covers page query costs.

### Startup refresh discovery after item 04

Three offline Chromium samples with 50,000 keywords measured the elapsed time from server bind until refresh reported its eligible count or completed with zero candidates. The browser loaded the dashboard during each measurement.

| Fixture | Before item 04, median | After item 04, median |
| --- | ---: | ---: |
| All keywords fresh | 1,616 ms | 308 ms |
| All keywords eligible | 1,974 ms | 315 ms |
| First usable view with all keywords eligible | 731 ms | 454 ms |

A separate 50,000-keyword run deliberately held discovery on the worker. The browser reached its first usable cached view at 460 ms and discovery completed at 2,072 ms.

The query uses the existing SQLite indexes and selects only the eligible keyword and popularity. The worker keeps the selection and sends one batch at a time. The compatibility test compares the new result with the previous rules for both research settings, incomplete metrics, expiry boundaries, and older keyword data. Tests also cover stopping during discovery, foreground edits while reading a batch, and selecting again after reauthentication.

### Keyword paging after item 05

Three offline Chromium samples with 50,000 keywords measured the dashboard's existing numbered pages. API timings include reading the response body.

| Measurement | Before item 05, median | After item 05, median |
| --- | ---: | ---: |
| Browser Next click to replacement rows | 277 ms | 98 ms |
| Research first, middle, and last page | 218 ms, 2,227 ms, 2,632 ms | 36 ms, 66 ms, 70 ms |
| Owned first, middle, and last page | 203 ms, 2,115 ms, 2,686 ms | 59 ms, 62 ms, 66 ms |
| Owned rank-filtered page | 1,206 ms | 35 ms |
| Research last-page response body | 304 KB | 37 KB |

SQLite uses a covering index for keyword metrics and a temporary sort over the narrow page keys. The query reads display details after choosing the page. SQLite maintains rank on the associated row, and count caching is tied to the reader's database snapshot. A one-time schema upgrade took 1.8 seconds on a copy with 100,000 associations across the two apps. The default API response retains full ranking data. Numbered paging keeps offsets because cursor paging would need additional indexes for the joined sort keys and a way to reach an arbitrary page number.

### View ownership after item 06

The table cancels superseded reads and keeps displayed rows, counts, page number, and selection tied to their view. App and filter changes show a table loading state while their data arrives. Keyword saves refresh the current page only for the affected app and country. Top Apps and position history cancel their reads on close or replacement.

Regression tests deliberately complete requests in reverse order. They verify that a favorite save leaves the newly selected app's rows and selection intact, a late poll preserves the saved favorite, and superseded page and dialog errors leave the current loading state intact. A Chromium fixture held the destination app's keyword page open and confirmed that the old app's rows cleared while the keyword input remained usable.

### App deletion and recreation after item 07

Each stored app has a persistent instance ID, including apps in older databases. Apple metadata and dashboard keyword writes check the original app instance before committing. Pending confirmations and sign-in retries carry that instance through to the server. Deleting an app commits the app, ratings, keyword associations, and rank history across countries together. Re-adding the same app ID creates a new instance.

Regression tests cover late metadata and keyword responses, owned and custom research apps, and a forced database failure during association cleanup. The failure rolls back the entire deletion. Duplicate owned-app adds keep the existing record and its metadata.

### Cached startup after item 08

The sidebar returns cached SQLite data before the dashboard requests Apple metadata. The dashboard validates the saved app against the cached list and loads that app's keyword page. Background hydration shares overlapping requests, runs up to four lookups at a time, and merges successful results into matching app instances. An older cached read preserves newer metadata already displayed.

An offline Chromium run with 50,000 keywords per app reached the first usable view in 232 ms from server bind while the Apple lookup was held open. The browser switched apps, accepted input, and then displayed the updated metadata while keeping the selected app. That run recorded zero browser tasks over 50 ms during startup and the app switch. Automated tests also cover a missing saved app, a failed Apple lookup, and local keyword edits during hydration.

### Overlapping keyword actions after item 09

The write worker checks the original app and keyword association in the same transaction as each change. A deletion cancels an earlier pending add for that app, country, and keyword, including an add paused for sign-in. Re-adding a keyword creates a new association ID, so an earlier note, favorite, delete confirmation, retry, or selected refresh cannot target the replacement.

The dashboard process rejects overlapping Apple-backed updates for the same country and keyword with `KEYWORD_BUSY`. Apple calls run outside SQLite transactions, and local writes and unrelated keywords can proceed independently. Responses count the changes that committed and identify skipped targets. Regression tests cover the database upgrade, a note save in another app during a pending add, stale edits against a re-added keyword, and duplicate retries.

The offline Chromium fixture passed with 1,000 and 50,000 keywords. In a separate delete-confirmation check on the 1,000-keyword fixture, replacing a keyword from another database connection while confirmation was open left the new row intact. The dashboard reported zero deletions and one skipped keyword.

### Status and sign-in recovery after item 10a

Refresh status carries a run ID, and setup and sign-in status carry operation and prompt IDs. The browser waits for each status read to settle and discards reads invalidated by a start, stop, or answer. A late stop or an answer for a replaced prompt returns a conflict.

Sign-in resumes each pending keyword action once against its original app and keyword targets. Retry-failed rechecks the captured associations and skips replacements and newly failed keywords. Startup refresh only resumes the run that requested sign-in, then rediscovers eligible work.

Regression tests cover deferred status responses, replacement prompts of the same kind, stale refresh commands, and an app switch during sign-in. The offline Chromium smoke test also verified that the original add resumed once and the dashboard accepted input and app switching while Apple was pending.

### Selected force refresh after item 10b

The server returns `409 FORCE_REFRESH_BUSY` for a second selected refresh while one is running, even across apps or countries. The browser disables Force Refresh during the request and any sign-in needed to resume the original selection. The same menu keeps Copy and Delete available.

Regression tests hold a request open, check the busy response and release after either outcome, and verify sign-in resumes the original selection once. Offline Chromium confirmed the disabled action becomes available again when the request completes.

### Search and paging after item 11

Keyword search sends the final text after a 300 ms pause. Reset filters cancels any pending search and applies immediately. Prev and Next follow the table's page bounds during keyword operations. Regression tests hold an add open while paging in both directions, check that each page owns its selection, and verify repeat submissions stay disabled. The force-refresh, keyword-conflict, delete-confirmation, and sign-in tests also pass.

Three offline Chromium samples on the same 50,000-keyword fixture compare with the retained baseline below.

| Measurement | Baseline median | After item 11 median |
| --- | ---: | ---: |
| Server bind to usable cached view | 220 ms | 221 ms |
| Type and switch apps while Apple metadata is pending | 201.1 ms | 196.5 ms |
| Browser Next click to new rows | 89.6 ms | 91.1 ms |
| Research first, middle, and last page API | 35.7, 64.2, 65.9 ms | 35.9, 63.6, 68.6 ms |
| Owned first, middle, and last page API | 62.5, 62.9, 65.6 ms | 64.5, 62.3, 65.7 ms |
| Owned rank-filtered page API | 35.5 ms | 36.3 ms |
| Cached page read during an external write lock | 67.8 ms | 66.3 ms |
| Status read during the lock | 1.0 ms | 1.0 ms |
| Note save including the deliberate lock hold | 125.8 ms | 122.9 ms |

The slowest `/health` response was 2.3 ms during paging, 6.5 ms during write contention, and 15.5 ms during startup. Chromium recorded one 58 ms task during startup and zero tasks of 50 ms or longer during paging and app switching.

### Retained benchmark baseline after item 12

Three offline Chromium samples on macOS arm64, Node 22.23.2, and Chromium 145.0.7632.6 used 50,000 keywords per app. The benchmark ran against the dashboard runtime at commit `b379519` before SQLite write scheduling changes. Each sample held the Apple metadata lookup open until the browser showed cached rows, accepted input, and switched to the owned app. Releasing the lookup updated the selected app's metadata and preserved the typed input.

| Measurement | Median | Maximum |
| --- | ---: | ---: |
| Server bind to usable cached view while Apple was pending | 220 ms | 332 ms |
| Type in the input and switch to the owned app's rows while Apple was pending | 201.1 ms | 211.6 ms |
| Browser Next click to new rows | 89.6 ms | 90.8 ms |
| Research first, middle, and last page API | 35.7, 64.2, 65.9 ms | 36.0, 64.3, 69.2 ms |
| Owned first, middle, and last page API | 62.5, 62.9, 65.6 ms | 70.5, 66.4, 69.5 ms |
| Owned rank-filtered page API | 35.5 ms | 37.2 ms |
| Cached page read during the external write lock | 67.8 ms | 68.9 ms |
| Status read during the external write lock | 1.0 ms | 1.1 ms |
| Note save including the deliberate lock hold | 125.8 ms | 126.5 ms |

The locked read saw the prior committed snapshot. The note save waited for release and committed to the intended app in every sample. The slowest `/health` response was 5.9 ms during contention, 2.1 ms during browser paging, and 11.7 ms during startup. Chromium recorded zero tasks of 50 ms or longer during the measured browser scenarios. [Benchmark instructions](scripts/README.md#dashboard-performance-baseline)

### SQLite write scheduling after item 13

Failure records for accepted adds now wait in submission order for background queue space. The writer still reserves eight of its 32 pending slots for foreground work and gives queued foreground writes priority. An enrichment failure record that hits a SQLite busy timeout requeues and checks the original app and keyword associations again before writing.

A real-worker check held a second SQLite connection's write lock through a timeout and filled all 32 pending slots. The cached keyword page completed while the lock was held. After release, all queued writes finished and the accepted keyword appeared under **Refresh failed keywords** with a retryable failure. A regression test also verifies that recovery leaves completed keywords and removed associations alone.

Three offline Chromium samples per build used the same 50,000-keyword fixture. The baseline was rerun from `ba753f2` immediately before the item 13 samples. Variable host load limits what these timing differences say about the queue change.

| Measurement | Baseline median | After item 13 median |
| --- | ---: | ---: |
| Server bind to usable cached view | 991 ms | 887 ms |
| Type and switch apps while Apple metadata is pending | 273.9 ms | 230.4 ms |
| Browser Next click to new rows | 108.3 ms | 94.7 ms |
| Research first, middle, and last page API | 45.2, 75.0, 85.2 ms | 37.2, 67.8, 70.6 ms |
| Owned first, middle, and last page API | 96.4, 74.3, 82.5 ms | 68.7, 66.9, 72.0 ms |
| Owned rank-filtered page API | 47.4 ms | 38.3 ms |
| Cached page read during an external write lock | 90.7 ms | 67.0 ms |
| Status read during the lock | 2.3 ms | 1.3 ms |
| Note save including the deliberate lock hold | 158.4 ms | 129.8 ms |

After item 13, the slowest `/health` response during write contention was 11.6 ms. Chromium recorded two long tasks during startup, with a maximum of 152 ms, and none during app switching or paging.

### Keyword count cache after item 14

The cache was removed. On the 50,000-keyword fixture it saved 31 ms on a typical Next click and about 45 ms on repeated rank-filtered reads. The gain largely disappeared during writes, so the dashboard now computes counts in the same transaction as the page rows and associations. This removes cache keys, version tracking, and eviction from the page reader.

Six paired offline runs on macOS arm64 used Node 22.23.2, Chromium 145, and 50,000 keywords per app. The runs alternated which build went first. The uncached build skipped count reuse and its SQLite version check. Both builds read counts, page rows, and associations in one transaction.

| Measurement | With cache, p50 / p95 | Without cache, p50 / p95 |
| --- | ---: | ---: |
| Browser Next click to new rows | 93.0 / 99.3 ms | 124.2 / 139.7 ms |
| Repeat the middle Research page | 64.4 / 69.5 ms | 95.7 / 109.5 ms |
| Repeat an owned-app rank-filtered page | 28.5 / 30.3 ms | 73.7 / 86.1 ms |
| Rank-filtered paging between count-changing commits | 74.1 / 88.4 ms | 73.1 / 86.9 ms |
| Browser Next click during periodic note commits | 119.5 / 130.7 ms | 122.3 / 142.9 ms |

The API rows each include 72 requests per build. For paging between commits, an external connection removed or restored a ranked keyword association before each request. Each response returned the expected filtered and associated counts, page number, and row count. During browser paging with periodic note commits, Chromium recorded zero tasks of 50 ms or longer and `/health` stayed below 8 ms in both builds.

## Implementation checklist

| ID | Required change and reason | Suggested solution | What to test or check | Prerequisites |
| --- | --- | --- | --- | --- |
| 01 ✓ | Make the latency and ordering failures reproducible. The original measurements used a one-off harness. | Build an offline fixture with 1,000, 10,000, and 50,000 keywords across owned and research apps, plus delayed Apple responses. Record time to first usable view, click to new rows, API latency during concurrent work, server event-loop delay, and browser long tasks. Use controllable promises for correctness tests so response order is deterministic. | Exercise startup with zero and many eligible keywords, shallow and deep pages, rank filtering, and reauth. Probe a lightweight endpoint while each slow operation runs. Verify inputs respond during background work and record latency percentiles so the same fixture can be used for before-and-after comparisons. | — |
| 02 ✓ | Keep Apple sign-in off the HTTP thread. Proof computation, password derivation, and SRP math previously blocked the dashboard server. Keychain and the optional Ruby helper also ran synchronously. | Run proof computations in a [worker with a deadline](cli/services/auth/aso-auth-proof.ts). Use asynchronous password derivation, subprocesses, and session-file I/O. Keep one active sign-in and resume the original action once. | Run silent session reuse, credential and 2FA prompts, Keychain success and failure, and retries with synthetic or mocked inputs. Check status and cached reads during sign-in. Verify prompt order and the original operation target. | 01 |
| 03 ✓ | Isolate expensive SQLite work from HTTP handling. Keyword pages and refresh discovery previously shared the request thread. | Use bounded workers for page reads, refresh discovery, and writes. Read counts, rows, and associations from one snapshot and prioritize queued foreground writes. | The offline benchmark probes lightweight routes during deep pages, refresh, and a shared-database write lock. Regression tests cover snapshot consistency when edits commit mid-read, legacy database support, and stopping during discovery. | 01 |
| 04 ✓ | Make startup refresh discovery scale. The old path loaded all country keywords, associations, and ranking arrays to check eligibility. | Use an [indexed eligibility query](cli/db/keyword-refresh-candidates.ts) and read the worker’s selection in bounded batches. | The offline benchmark measures startup and candidate discovery with 50,000 keywords. Tests cover equivalence with the original rules, cached pages during discovery, manual start, stop, foreground mutation priority, and auth resume. | 03 |
| 05 ✓ | Make keyword pages cheap as app size and page depth grow. The old page query sorted wide rows, repeatedly counted results, and parsed ranking arrays. | Page narrow indexed keys, cache counts within each database version, store current rank, and use a compact table response. | Compare the first, middle, and last pages in both app types. Regression tests cover filters, sorts, ties, null ranks, statuses, notes, rank updates, and count invalidation across shared database connections. | 03 |
| 06 ✓ | Scope browser results and loading state to the active view. Earlier page reads, saves, and dialog requests could update a different view. | Key table reads by app, country, page, sort, and filters. Cancel superseded reads and refresh only the current view for the affected app. Keep the displayed page label and rows together. | Hold and reorder app, filter, page, and dialog requests. Verify that an older poll preserves a saved favorite and a write for another app preserves current rows and selection. | 01 |
| 07 ✓ | Protect app deletion and recreation from late writes. Metadata hydration could recreate a deleted app, and app deletion removed associations and the app in separate steps. | Update metadata only for the app instance that started the lookup. Delete the app and its app-specific data in one transaction. Check the instance when delayed keyword writes commit. Reuse the existing instance on duplicate owned-app adds. | Delete or re-add an owned or custom research app during pending writes. Verify old results leave the replacement intact and a failed cleanup rolls back the deletion. | 01 |
| 08 ✓ | Return cached startup data before Apple metadata arrives. The sidebar response previously waited for every stale owned-app lookup. | Serve the cached sidebar from `GET /api/apps` and load keywords for the validated selection. Fetch stale metadata separately through `GET /api/apps/metadata`, with bounded concurrency and deduplication. Apply results through the app lifecycle checks in 07. | Hold or fail Apple lookups while loading cached rows, switching apps, and editing keywords. Verify saved selection, Research fallback, and updates to the same app instance. | 06, 07 |
| 09 ✓ | Make overlapping keyword mutations safe. Keyword add waits on Apple before creating associations. Delete, notes, favorites, retry, and refresh can overlap with that work or with one another. | Check association and deletion IDs in the write transaction. Keep Apple calls outside database transactions. Reject conflicting metric work per country and keyword with `KEYWORD_BUSY`. Show the API's committed `removedCount` and any skipped targets. | Add in one app while editing a different keyword in another. Race add and remove on the same target, including across sign-in. Reject old saves and confirmations against a re-added keyword. Verify retry and refresh leave replaced associations intact. | 06, 07 |
| 10a ✓ | Tie startup refresh, sign-in, and setup status to the operation that owns it. The status polls can overlap and a prompt answer can arrive after the next prompt opens. | Poll again after the previous read settles and ignore reads superseded by start, stop, restart, or a prompt submission. Tie stop requests to the refresh run they were issued for. Require the ID of the exact active prompt when accepting an answer. Preserve the captured app and keyword targets when resuming an action after sign-in. | Hold status reads across operation changes and send a stale stop after a restart. Submit a delayed answer after a prompt of the same kind opens. Switch apps during sign-in and verify the original action resumes once with its original targets. | 02, 06, 09 |
| 10b ✓ | Give [selected force refresh](docs/aso-runtime-flows.md#flow-b4-dashboard-force-refresh-selected-keywords) one active request per dashboard process. The existing per-keyword guard covers shared keys, so requests for disjoint selections can still overlap and compete for the same progress message. | Disable repeat submissions in the dashboard, including during sign-in for a pending refresh, and return a clear busy response to an overlapping API request. Keep the per-keyword checks for conflicts with add and retry, and preserve the existing success, failure, and skipped counts. Update the runtime docs when the guard ships. | Hold a refresh open and submit a second request with different keywords. Verify the busy response leaves the first run's progress and result intact. Verify force refresh becomes available again when the active run finishes or fails, and the original request can still resume after sign-in. | 02, 06, 09 |
| 11 ✓ | Reduce requests while typing and keep pagination usable during unrelated work. [Keyword polling](cli/dashboard-ui/hooks/use-keyword-page.ts#L91) already skips requests while a read is in flight. Pagination previously depended on the shared loading banner. | Debounce keyword search and let users turn pages during unrelated actions. Keep table results and selection scoped to their page, app instance, and filters. Use overlap tests to decide which other controls can stay available. Preserve delete confirmations, duplicate-submit protection, and Apple-session requirements. | Type several characters quickly and verify the table requests the final search once. Hold an unrelated action open and verify paging still works. Check that duplicate and conflicting actions remain guarded. | 06, 09, 10a, 10b |
| 12 ✓ | Trim the [offline benchmark](scripts/README.md#dashboard-performance-baseline) and record a fresh baseline. | Keep 50,000-keyword paging, an external SQLite write lock, and startup with the Apple lookup from `/api/apps/metadata` held open. Use focused regression tests for request ordering. | Run the retained scenarios on the code with 07–09 complete. Verify that cached rows are usable while the Apple lookup is pending and record paging and request latency before changing their runtime paths. | 08, 09 |
| 13 ✓ | Simplify SQLite write scheduling. | Start with how work enters the existing writer queue when it fills. Keep app and keyword validation in the same transaction as the write. Preserve foreground priority and the queue's recovery for accepted adds. | Hold an external SQLite write lock and verify reads stay responsive. Fill the queue and verify accepted keywords finish enrichment or reach a retryable failure. | 09, 12 |
| 14 ✓ | Measure whether the keyword count cache is worth keeping. | Compare end-to-end paging with and without cached counts on the 50,000-keyword fixture. Read counts, rows, and associations in one SQLite transaction in both versions. | Measure repeated reads and paging while writes commit. Use the latency difference to decide whether to keep the cache. | 11, 13 |

Compare the retained benchmark scenarios against the baseline on the same fixture. Track browser responsiveness and lightweight API latency independently from how long the underlying job takes. Re-profile remaining synchronous work such as static-file reads, history pruning, and large table or sidebar renders if the trace shows they still affect interactions.
