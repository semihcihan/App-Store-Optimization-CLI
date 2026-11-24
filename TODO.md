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

## Implementation checklist

**Before 07, trim the offline benchmark.** Keep 50,000-keyword paging, an external SQLite write lock, and startup with delayed Apple metadata. Use focused regression tests for request ordering. Record a baseline for the retained scenarios before changing their runtime paths.

Land 07 and 08 as the next dashboard changes so deleted apps stay deleted and cached keywords open while Apple metadata loads. Take the remaining fixes one at a time.

| ID | Required change and reason | Suggested solution | What to test or check | Prerequisites |
| --- | --- | --- | --- | --- |
| 01 ✓ | Make the latency and ordering failures reproducible. The original measurements used a one-off harness. | Build an offline fixture with 1,000, 10,000, and 50,000 keywords across owned and research apps, plus delayed Apple responses. Record time to first usable view, click to new rows, API latency during concurrent work, server event-loop delay, and browser long tasks. Use controllable promises for correctness tests so response order is deterministic. | Exercise startup with zero and many eligible keywords, shallow and deep pages, rank filtering, and reauth. Probe a lightweight endpoint while each slow operation runs. Verify inputs respond during background work and record latency percentiles so the same fixture can be used for before-and-after comparisons. | — |
| 02 ✓ | Keep Apple sign-in off the HTTP thread. Proof computation, password derivation, and SRP math previously blocked the dashboard server. Keychain and the optional Ruby helper also ran synchronously. | Run proof computations in a [worker with a deadline](cli/services/auth/aso-auth-proof.ts). Use asynchronous password derivation, subprocesses, and session-file I/O. Keep one active sign-in and resume the original action once. | Run silent session reuse, credential and 2FA prompts, Keychain success and failure, and retries with synthetic or mocked inputs. Check status and cached reads during sign-in. Verify prompt order and the original operation target. | 01 |
| 03 ✓ | Isolate expensive SQLite work from HTTP handling. Keyword pages and refresh discovery previously shared the request thread. | Use bounded workers for page reads, refresh discovery, and writes. Read counts, rows, and associations from one snapshot and prioritize queued foreground writes. | The offline benchmark probes lightweight routes during deep pages, refresh, and a shared-database write lock. Regression tests cover snapshot consistency when edits commit mid-read, legacy database support, and stopping during discovery. | 01 |
| 04 ✓ | Make startup refresh discovery scale. The old path loaded all country keywords, associations, and ranking arrays to check eligibility. | Use an [indexed eligibility query](cli/db/keyword-refresh-candidates.ts) and read the worker’s selection in bounded batches. | The offline benchmark measures startup and candidate discovery with 50,000 keywords. Tests cover equivalence with the original rules, cached pages during discovery, manual start, stop, foreground mutation priority, and auth resume. | 03 |
| 05 ✓ | Make keyword pages cheap as app size and page depth grow. The old page query sorted wide rows, repeatedly counted results, and parsed ranking arrays. | Page narrow indexed keys, cache counts within each database version, store current rank, and use a compact table response. | Compare the first, middle, and last pages in both app types. Regression tests cover filters, sorts, ties, null ranks, statuses, notes, rank updates, and count invalidation across shared database connections. | 03 |
| 06 ✓ | Scope browser results and loading state to the active view. Earlier page reads, saves, and dialog requests could update a different view. | Key table reads by app, country, page, sort, and filters. Cancel superseded reads and refresh only the current view for the affected app. Keep the displayed page label and rows together. | Hold and reorder app, filter, page, and dialog requests. Verify that an older poll preserves a saved favorite and a write for another app preserves current rows and selection. | 01 |
| 07 | Protect app deletion and recreation from late writes. [Metadata hydration](cli/dashboard-server/server.ts#L563) can recreate a deleted app through the [snapshot upsert](cli/db/owned-apps.ts#L164). [App deletion](cli/dashboard-server/dashboard-db-tasks.ts#L106) currently removes associations and the app in separate steps. | Delete the app and its keyword associations in one transaction. Make hydration update only an existing app record. Check the identity of the original app record when committing delayed metadata or keyword adds so a newly created record with the same app ID is protected. | Delete an owned app during hydration or a pending keyword add, and delete a custom research app during a pending keyword add. Verify there are no orphaned associations. Re-add the same app ID before the old request completes and verify the new record stays untouched. | 01 |
| 08 | Open cached keywords before Apple metadata arrives. The [app list request](cli/dashboard-server/server.ts#L545) currently waits for stale owned-app lookups before startup can load keywords. | Use a cached-only app-list read at startup, validate the selected app, and show its first keyword page. Reuse the existing hydration request in the background, deduplicate overlapping requests, and apply results through the checks from 07. | Hold the Apple lookup open and verify the saved app, first page, and app switching work before it finishes. Check that lookup failure leaves the cached view usable, a missing saved app falls back correctly, and fresh metadata updates the sidebar without changing the selection. | 06, 07 |
| 09 | Fix specific conflicts on a keyword association. A [pending add](cli/dashboard-server/routes/keyword-handlers.ts#L94) can overlap removal, and an old note or favorite save can target a recreated association. | Reject stale writes at commit where those actions conflict. Keep Apple calls outside database transactions and retain existing action guards until their overlap tests pass. Use the API's `removedCount` for the dashboard confirmation. | Hold an add across removal of the same keyword. Hold an edit across deletion and recreation of the association. Verify the stale request leaves the current data intact and the delete confirmation reflects the count that committed. | 06, 07 |
| 10 | Fix stale status during refresh, sign-in, and setup. Handle overlapping [force-refresh requests](docs/aso-runtime-flows.md#flow-b4-dashboard-force-refresh-selected-keywords) as a separate change. | Poll after the previous request settles and ignore reads superseded by a newer action. Give each prompt an ID and require that ID when submitting its answer. Allow one active force refresh, disable repeat submissions in the dashboard, and return a clear busy response to overlapping API calls. Update the force-refresh contract when the guard ships. | Hold status reads across start, stop, restart, and prompt submission. Check that a delayed answer to an earlier prompt of the same kind cannot advance the current prompt. Confirm sign-in still resumes the original action once. Hold a force refresh open and verify a second request gets a busy response and the first reports its own result. | 02, 06 |
| 11 | Reduce requests while typing and keep pagination usable during unrelated work. The [keyword poll](cli/dashboard-ui/hooks/use-keyword-page.ts#L85) already skips requests while a read is in flight. | Debounce keyword search and let users change pages during unrelated actions. Use the overlap tests to decide which other controls can stay available. Preserve delete confirmations, duplicate-submit protection, and Apple-session requirements. | Type several characters quickly and verify the table requests the final search once. Hold an unrelated action open and verify paging still works. Check that duplicate and conflicting actions remain guarded. | 06, 09, 10 |

### Runtime cleanup

- **After 07 and 09, simplify write scheduling.** Use the transaction boundaries and stale-write checks from those items to decide which writes need to share a queue. If scheduling blocks either fix, simplify that path in the same change. Verify that reads stay responsive during an external SQLite write lock and that accepted keyword adds can finish or reach a retryable failure under queue pressure.
- **After 07–11, revisit the count cache.** Use the 50,000-keyword fixture to compare end-to-end paging with and without cached counts, both for repeated reads and while writes commit. Use one SQLite read transaction for counts, rows, and associations in both versions. Decide whether the measured latency savings justify keeping the cache.

Compare the retained benchmark scenarios against the baseline on the same fixture. Track browser responsiveness and lightweight API latency independently from how long the underlying job takes. Re-profile remaining synchronous work such as static-file reads, history pruning, and large table or sidebar renders if the trace shows they still affect interactions.
