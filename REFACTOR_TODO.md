# Dashboard simplification

The first eight items give dashboard actions and views clear owners. The remaining work moves server workflows out of HTTP handlers, consolidates dispatch policy, and verifies the final result.

The original regression involved **Add Keywords and Refresh failed keywords**. Holding an add open and completing a retry made the shared progress banner go blank while the add was still pending. [Keyword action lifecycle](cli/dashboard-ui/hooks/use-keyword-actions.ts) · [Overlap and ordering tests](cli/dashboard-ui/app.behaviors.test.tsx)

## Checklist

| ID | Status | Work | Depends on | Done when |
| --- | --- | --- | --- | --- |
| 01 | Done | Capture the overlapping-action regression | — | A deferred-response test fails on the current code for the missing progress message. |
| 02 | Done | Give Add and Retry one action lifecycle | 01 | Each action owns its progress and original target. Sign-in resumes it once, and the overlap test passes. |
| 03 | Done | Move Force Refresh onto that lifecycle | 02 | One lifecycle handles all three keyword actions. Duplicate submissions stay guarded through sign-in and resume. |
| 04 | Done | Give background refresh and its controls one owner | 03 | Startup and manual refresh share one run state. Start, stop, and sign-in recovery act on the intended run. |
| 05 | Done | Group the keyword table and its local edits | 02 | The table owns its active view and selection. Notes, favorites, and delete refresh the affected view through one path. |
| 06 | Done | Consolidate sidebar data and app selection | — | One owner loads and merges app data, and delayed responses respect the user's selected app. |
| 07 | Done | Move keyword detail dialogs and menu behavior to their features | 05 | Top Apps and Position History own their reads. Shared menu dismissal replaces the repeated listeners where behavior matches. |
| 08 | Done | Reduce `App` to dashboard composition | 03–07 | The root wires features together through a small set of values and callbacks. Feature-specific state and markup live together. |
| 09 | Open | Pull keyword workflows out of HTTP handlers | — | Retry, Force Refresh, and Add can be exercised with typed inputs and results, including auth and partial failures. |
| 10 | Open | Put API routes and request policy in one place | 09 | Each route declares its handler, database preparation, and foreground treatment together. |
| 11 | Optional | Consolidate duplicated auth and setup prompt mechanics | 04, 10 | Shared mechanics remove duplicate code and each flow retains its own lifecycle rules. |
| 12 | Open | Review what disappeared and run the relevant verification | 08, 10 | The final diff shows fewer copies of state and request orchestration. Dashboard tests and checks for affected runtime paths pass. |

## Implementation notes

### 01 · Capture the overlap

Use the deferred-response pattern in `app.behaviors.test.tsx`. Start Add with a new keyword, then start Retry with a different failed keyword. Resolve Retry first. Assert that Add still shows progress and blocks duplicate submission, then resolve Add and verify it settles. Use the two completion orders if the implementation has separate cleanup paths. Land the regression with its fix in item 02. [Existing deferred-add test](cli/dashboard-ui/app.behaviors.test.tsx#L1191)

### 02 · Give Add and Retry one lifecycle

- Keep one record per active invocation with its action ID, captured target, and phase. Derive busy state and feedback from those records. Give active progress precedence in the shared banner, and let completion remove only that invocation's progress. Each action still determines its own messages and counts.
- Give the lifecycle one place to request or join sign-in and resume work after the matching operation succeeds. Keep the app ID, app instance ID, country, and keyword selection from submission time, along with Add's deletion IDs or Retry's `retryResumeId` from the server. A resumed request that still needs sign-in falls back to the existing manual retry path.
- Keep `useAuthFlow` focused on sign-in status and prompts as each action migrates. Delete the corresponding pending-action copies, special-case busy flags, and replay branches when their replacements are in use. Preserve Add's rule for clearing the input only if its normalized keywords still match the submitted input.
- Test silent sign-in, joining an active sign-in, switching apps during sign-in, and a second auth error after resume. Keep the full-dashboard scenarios and exercise the shared transitions directly with deferred promises. [Browser auth tests](cli/dashboard-ui/app.auth.test.tsx) · [Shared lifecycle tests](cli/dashboard-ui/hooks/use-keyword-actions.test.tsx)

### 03 · Move Force Refresh onto the same lifecycle

Capture the action-menu selection, including association IDs, in the action record. Use that record to own the browser's single Force Refresh slot through the request, sign-in handoff, and resume. Replace the separate owner and phase bookkeeping once the lifecycle handles both. Keep the server's process-wide busy response and per-keyword conflict checks. Exercise repeat submissions, stale selections, partial success, Search Ads unavailability, and Copy or Delete while Force Refresh is pending. [Browser force-refresh tests](cli/dashboard-ui/app.interactions.test.tsx#L744) · [Server force-refresh handler](cli/dashboard-server/routes/keyword-handlers.ts#L533)

### 04 · Give background refresh one run owner

Move polling, start and stop commands, manual completion feedback, and the refresh banner's state behind one refresh owner used by the settings controls. Reuse `useStatusPoll` for superseded reads. Hand sign-in recovery through the lifecycle from item 02 with the failed `runId`, and resume once for that run. Keep settings form state local. Check that a late poll or old stop cannot affect a newer run, stopping during discovery works, and manual completion feedback belongs to the run that requested it. [Refresh commands](cli/dashboard-ui/hooks/use-background-refresh.ts) · [Status polling](cli/dashboard-ui/hooks/use-status-poll.ts) · [Refresh contract](docs/aso-runtime-flows.md#flow-d-startup-background-refresh)

### 05 · Group the keyword table and local edits

Keep filters, sorting, pagination, selection, and query construction together around `useKeywordPage` and `useSelection`. Give favorite, note, and delete actions a consistent way to pass their original app and association IDs to the API and refresh the affected view. Let controls own draft values and local feedback, and use the same write path for keyboard and menu delete confirmations. The page read should keep the latest filters and page for the affected app, preserve another app's view, and supersede a poll that predates a save. Check search debounce, paging during a write, stale confirmations, and saves that finish after an app, filter, or page change. [Keyword page and scoped refresh](cli/dashboard-ui/hooks/use-keyword-page.ts) · [Selection](cli/dashboard-ui/hooks/use-selection.ts) · [Ordering tests](cli/dashboard-ui/app.behaviors.test.tsx#L1094)

### 06 · Consolidate sidebar data and app selection

Give the sidebar's data one owner for cached list reads, background metadata merging, and list refresh after app additions and deletions. Expose the selected app to the table and use one selection path for the sidebar, startup fallback, and selecting a newly added app. Preserve selection changes made while requests are pending, including a switch away and back. Merge metadata only for the matching app instance, and make cached rows usable before Apple responds. Check missing saved selections, partial add failures, delayed metadata after delete and re-add, and an older cached response arriving after metadata. [Sidebar loading and hydration](cli/dashboard-ui/hooks/use-sidebar-apps.ts) · [Server metadata](cli/dashboard-server/owned-app-metadata.ts) · [Sidebar contracts](docs/aso-runtime-flows.md#flow-e-app-doc-hydration)

### 07 · Localize detail dialogs and menu behavior

Keep one active keyword detail selection. Let the mounted Top Apps or Position History dialog own its request, loading, error, and display state. Reuse `useLatestRead` to discard superseded results. Move history chart and hover handling with the history dialog. Bring the outside-click and Escape behavior into the relevant menus and reuse the identical dismissal logic. Keep the numeric filter's apply-on-outside-click behavior explicit. Check closing or replacing dialogs with requests pending, app switching, keyboard dismissal, and applying or discarding filter edits. [Top Apps](cli/dashboard-ui/components/top-apps-dialog.tsx) · [Position History](cli/dashboard-ui/components/position-history-dialog.tsx) · [Menu dismissal](cli/dashboard-ui/hooks/use-menu-dismissal.ts) · [Latest-read helper](cli/dashboard-ui/hooks/use-latest-read.ts)

### 08 · Make the dashboard root compose features

Once state has moved with its features, compose the sidebar, keyword workspace, settings, and prompt dialogs from `App`. Pass the selected app, scoped refresh requests, and other cross-feature inputs through direct props and callbacks. Remove forwarding functions and effects whose only job was to synchronize the former split ownership. Check whether a developer adding a table action or changing a dialog can find the relevant implementation and tests from that feature. [Dashboard root](cli/dashboard-ui/App.tsx) · [Keyword workspace](cli/dashboard-ui/components/keyword-workspace.tsx) · [Sidebar](cli/dashboard-ui/components/dashboard-sidebar.tsx)

### 09 · Pull keyword workflows out of HTTP handlers

Start with Retry Failed, then move Force Refresh and the two-stage Add. Have handlers parse input and translate outcomes to the existing HTTP response. Put target capture, conflict claims, retry tokens, pipeline calls, and result counts in callable functions. Use the existing keyword pipeline and database task interfaces. Keep claim release tied to the actual work, including Add's background enrichment, and keep accepted enrichment failures recoverable when writes are delayed. Focus workflow tests on stale targets, claim release, one-use retry IDs, and committed counts. Retain route tests for status codes, auth details, and JSON response shapes. [Keyword handlers](cli/dashboard-server/routes/keyword-handlers.ts) · [Database task boundary](cli/dashboard-server/dashboard-db-tasks.ts#L183) · [Keyword route tests](cli/dashboard-server/server.keywords.test.ts)

### 10 · Put route policy next to the route

Use an explicit method-and-path table or an equally small dispatcher. Move the URL-based database preparation check and the per-handler foreground wrappers into the route declarations. Apply common request dispatch, foreground cleanup, and unexpected-error handling in one place. Preserve structured responses for expected failures and report unexpected failures once. Check that health and status routes stay responsive while database work is pending, and cover unknown routes, invalid bodies, and static-file fallback. [Current request dispatch](cli/dashboard-server/server.ts#L510) · [Route tests](cli/dashboard-server/server.routes.test.ts)

### 11 · Share auth and setup mechanics if the duplication remains

Start with the two prompt-response handlers, which both check a prompt ID, validate the answer, and return current status. Use the existing prompt session and status poll. Evaluate the two state managers separately once the handler change lands. Share their single-flight mechanics only if it removes code while keeping setup's force-prompt and start-refresh rules easy to follow. Check delayed answers to a replacement prompt of the same kind, failures, and setup completion. [Prompt response handlers](cli/dashboard-server/server.ts#L449) · [Prompt session](cli/dashboard-server/prompt-session.ts) · [Setup tests](cli/dashboard-server/setup-state.test.ts)

### 12 · Verify behavior and compare the result

- Review the diff for deleted duplicate flags, replay paths, manual reloads, and route wrappers. Count those ownership improvements alongside production lines and files. Check that the Add/Retry regression can be understood from one lifecycle and that a keyword workflow can be tested without an HTTP response mock.
- Run the dashboard suites and type checks. Update the linked runtime or error-handling docs when a behavior or an ownership description changes.

  ```sh
  npm test -- --watchman=false --runInBand 'cli/dashboard-(ui|server)/'
  npm run typecheck
  ```

- For changes to startup, paging, or database dispatch, compare the existing offline benchmark before and after on the same fixture and machine. Look at usable cached startup, Next-to-new-rows time, and health and status responses while an external SQLite connection holds a write lock. [Benchmark instructions](scripts/README.md#dashboard-performance-baseline) · [Recorded measurements](TODO.md#retained-benchmark-baseline-after-item-12)

## Behavior to preserve

- Users can page, switch apps, and make unrelated edits during slow Apple work. Only a response for the active view may update its rows, selection, loading, or error state.
- A delayed save, confirmation, or resumed action acts on the original app instance and keyword associations. The server rechecks those identities at commit. Deletion IDs let a removal cancel an earlier pending add.
- Each prompt answer and refresh command targets its own operation or run. Automatic sign-in recovery does one resume for the original action. Conflict checks still reject duplicate or overlapping work while independent actions can proceed.
- Keyword page rows and counts come from one SQLite snapshot. Cached reads remain responsive under write contention, and accepted background work can persist retryable failures. The shared keyword pipeline continues to support CLI and dashboard entry points. [Runtime flows](docs/aso-runtime-flows.md) · [Error handling](docs/aso-error-handling.md)
