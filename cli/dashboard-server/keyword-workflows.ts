import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { getOwnedAppById } from "../db/owned-apps";
import { mapToDashboardUserSafeError, type DashboardUserSafeError } from "../domain/errors/dashboard-errors";
import { normalizeKeyword } from "../domain/keywords/policy";
import { AsoAuthReauthRequiredError, isAsoAuthReauthRequiredError, type PopularityAuthRecovery } from "../services/keywords/aso-popularity-service";
import { keywordPipelineService, type PendingKeywordPopularityItem } from "../services/keywords/keyword-pipeline-service";
import { ASO_MAX_KEYWORDS, ASO_MAX_KEYWORDS_PER_REQUEST_ERROR } from "../shared/aso-keyword-limits";
import { hasSearchAdsUnavailableFailure } from "../shared/aso-keyword-utils";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import { logger } from "../utils/logger";
import { isAppChangedError, resolveAppTarget, type AppTarget } from "./app-target";
import { runDashboardDbTask, withDashboardDbWrites } from "./dashboard-db";
import type { AppKeywordTargets, KeywordTargets } from "./keyword-targets";
import { chunkArray } from "./refresh-utils";

export type KeywordAppInput = { appId: string; instanceId?: string; country: string };
type KeywordBatchInput = KeywordAppInput & { keywords: string[] };
export type AddKeywordsInput = KeywordBatchInput & { removalIds?: Record<string, string | null> };
export type SelectedKeywordsInput = KeywordBatchInput & { associationIds?: Record<string, string> };
export type ForceRefreshInput = SelectedKeywordsInput & { selections?: SelectedKeywordsInput[] };
export type RetryKeywordsInput = KeywordAppInput & { retryResumeId?: string };

type AuthResumeDetails = { removalIds?: Record<string, string | null>; retryResumeId?: string };
type KeywordWorkflowFailure = { ok: false; message: string } & (
  | { code: "INVALID_REQUEST" | "RETRY_CHANGED" | "FORCE_REFRESH_BUSY" | "AUTH_RECOVERY_FAILED" }
  | ({ code: "AUTH_REQUIRED" } & AuthResumeDetails)
);
export type KeywordWorkflowResult<T> = { ok: true; data: T } | KeywordWorkflowFailure;

type AddCounts = { cachedCount: number; pendingCount: number; failedCount: number };
type RetryCounts = { retriedCount: number; succeededCount: number; failedCount: number };
type ForceRefreshCounts = { requestedCount: number; succeededCount: number; failedCount: number };
type ForceRefreshResult = ForceRefreshCounts & BatchDetails & { batchError?: DashboardUserSafeError };
type BatchDetails = { skippedCount?: number; searchAdsUnavailable?: true };

type KeywordErrorDetails = { country: string } & (
  | { phase: "background-enrichment"; itemCount: number }
  | { phase: "background-order-refresh"; keywordCount: number }
  | { phase: "background-keyword-persistence"; appId: string }
  | { phase: "force-refresh-batch"; keywordCount: number }
);

type KeywordWorkflowDeps = {
  reportError: (error: unknown, details: KeywordErrorDetails) => void;
};

function validateKeywords(keywords: string[], enforceBatchLimit: boolean): KeywordWorkflowFailure | undefined {
  if (keywords.length === 0) {
    return { ok: false, code: "INVALID_REQUEST", message: "Please provide at least one keyword." };
  }
  if (enforceBatchLimit && keywords.length > ASO_MAX_KEYWORDS) {
    return { ok: false, code: "INVALID_REQUEST", message: ASO_MAX_KEYWORDS_PER_REQUEST_ERROR };
  }
}

function authRequired(error: unknown, details: AuthResumeDetails = {}): KeywordWorkflowFailure {
  if (error instanceof AsoAuthReauthRequiredError && error.terminal) {
    return {
      ok: false,
      code: "AUTH_RECOVERY_FAILED",
      message: "Apple Search Ads sign-in did not restore access. Check your Apple Ads account and retry the keyword action.",
    };
  }

  return {
    ok: false,
    code: "AUTH_REQUIRED",
    message: "Apple Search Ads session expired. Reauthenticate from the dashboard and retry.",
    ...details,
  };
}

const metricKey = (country: string, keyword: string) => JSON.stringify([country, keyword]);
const keywordNames = (scopes: AppKeywordTargets[]) =>
  new Set(scopes.flatMap(({ scope }) => scope.targets.map(({ keyword }) => keyword)));

function filterKeywordScopes(scopes: AppKeywordTargets[], keep: (keyword: string) => boolean): AppKeywordTargets[] {
  return scopes.flatMap(({ app, scope }) => {
    const targets = scope.targets.filter(({ keyword }) => keep(keyword));
    return targets.length > 0 ? [{ app, scope: { country: scope.country, targets } }] : [];
  });
}

export function createKeywordWorkflows(deps: KeywordWorkflowDeps) {
  const metricWork = new Map<string, AppTarget[]>();
  const backgroundAdds = new Set<KeywordAppInput>();
  let forceRefreshInProgress = false;
  // Keep large retry selections server-side so a resume request stays small.
  const pendingRetries = new Map<string, { app: AppTarget; scope: KeywordTargets }>();

  function hasPendingAdd(appId: string, country: string, instanceId?: string) {
    return Array.from(backgroundAdds).some((add) =>
      add.appId === appId && add.country === country && (instanceId === undefined || add.instanceId === instanceId)
    );
  }

  function rememberRetry(app: AppTarget, scope: KeywordTargets): string {
    const id = randomUUID();
    pendingRetries.set(id, { app, scope });
    if (pendingRetries.size > 32) {
      const oldest = pendingRetries.keys().next();
      if (!oldest.done) pendingRetries.delete(oldest.value);
    }
    return id;
  }

  function isKeywordBusy(app: AppTarget, key: string) {
    return metricWork.get(key)?.some((owner) => owner.appId !== app.appId || owner.instanceId === app.instanceId);
  }

  function claimKeywordMetrics(scopes: AppKeywordTargets[]): () => void {
    const claims = new Map<string, AppTarget[]>();
    for (const { app, scope } of scopes) {
      for (const { keyword } of scope.targets) {
        const key = metricKey(scope.country, keyword);
        const owners = claims.get(key);
        if (owners) owners.push(app);
        else claims.set(key, [app]);
      }
    }
    if ([...claims].some(([key, owners]) => owners.some((app) => isKeywordBusy(app, key)))) {
      throw Object.assign(new Error("Some of these keywords are already being updated. Try again when that work finishes."), {
        code: "KEYWORD_BUSY",
      });
    }
    for (const [key, owners] of claims) metricWork.set(key, owners);
    return () => {
      for (const [key, owners] of claims) {
        if (metricWork.get(key) === owners) metricWork.delete(key);
      }
    };
  }

  async function retryFailed({ appId, instanceId, country, retryResumeId }: RetryKeywordsInput, authRecovery?: PopularityAuthRecovery): Promise<KeywordWorkflowResult<RetryCounts & BatchDetails>> {
    const app = resolveAppTarget(appId, instanceId);
    const saved = retryResumeId === undefined ? undefined : pendingRetries.get(retryResumeId);
    if (retryResumeId !== undefined &&
        (!saved || saved.app.appId !== appId || saved.app.instanceId !== app.instanceId || saved.scope.country !== country)) {
      return { ok: false, code: "RETRY_CHANGED", message: "This keyword retry has expired or already resumed. Select Refresh failed keywords to try again." };
    }

    let release: (() => void) | undefined;
    let scope = saved?.scope;
    try {
      const failedTargets = await runDashboardDbTask("readFailedKeywordTargets", [appId, country], { app });
      scope ??= { country, targets: failedTargets };
      const failedByKeyword = new Map(failedTargets.map((target) => [target.keyword, target.associationId]));
      const active = saved
        ? { country, targets: scope.targets.filter((target) => failedByKeyword.get(target.keyword) === target.associationId) }
        : scope;
      release = claimKeywordMetrics([{ app, scope: active }]);
      if (retryResumeId !== undefined && !pendingRetries.delete(retryResumeId)) {
        return { ok: false, code: "RETRY_CHANGED", message: "This keyword retry has already resumed." };
      }
      const retryResult = await withDashboardDbWrites(false, () =>
        keywordPipelineService.retryKeywordMetrics(country, active.targets.map(({ keyword }) => keyword),
          ...(authRecovery ? [{ authRecovery }] : [])), app, active
      );
      const retried = {
        country,
        targets: active.targets.filter(({ keyword }) => retryResult.retriedKeywords.has(keyword)),
      };
      const result = await runDashboardDbTask("keywordRetryResult", [appId, retried], { app });
      const skippedCount = scope.targets.length - result.retriedCount;
      return {
        ok: true,
        data: {
          ...result,
          ...(skippedCount > 0 && { skippedCount }),
          ...(result.failedCount > 0 && retryResult.searchAdsUnavailable && { searchAdsUnavailable: true }),
        },
      };
    } catch (error) {
      if (scope && isAsoAuthReauthRequiredError(error)) return authRequired(error, { retryResumeId: rememberRetry(app, scope) });
      throw error;
    } finally {
      release?.();
    }
  }

  async function captureForceRefreshSelection(input: SelectedKeywordsInput, keywords: string[]): Promise<AppKeywordTargets> {
    const { appId, instanceId, country, associationIds } = input;
    const app = resolveAppTarget(appId, instanceId);
    const snapshot = await runDashboardDbTask("readKeywordTargets", [appId, country, keywords], { app });
    const targets = snapshot.filter(({ keyword, associationId }) => associationId !== null &&
      (!Object.prototype.hasOwnProperty.call(associationIds ?? {}, keyword) || associationIds?.[keyword] === associationId));
    return { app, scope: { country, targets } };
  }

  async function forceRefreshSelections(
    selections: SelectedKeywordsInput[], authRecovery?: PopularityAuthRecovery
  ): Promise<KeywordWorkflowResult<ForceRefreshResult>> {
    const countries = new Map<string, { keywords: Set<string>; scopes: AppKeywordTargets[] }>();
    for (const selection of selections) {
      const keywords = keywordPipelineService.normalizeKeywords(selection.keywords);
      const group = countries.get(selection.country) ?? { keywords: new Set<string>(), scopes: [] };
      countries.set(selection.country, group);
      for (const keyword of keywords) group.keywords.add(keyword);
      if (keywords.length === 0) continue;
      try {
        group.scopes.push(await captureForceRefreshSelection(selection, keywords));
      } catch (error) {
        if (!isAppChangedError(error) && (error as { code?: string }).code !== "NOT_FOUND") throw error;
      }
    }

    const requestedCount = [...countries.values()].reduce((count, { keywords }) => count + keywords.size, 0);
    if (!requestedCount) return { ok: false, code: "INVALID_REQUEST", message: "Please provide at least one keyword." };
    let succeededCount = 0;
    let failedCount = 0;
    let searchAdsUnavailable = false;
    let batchError: DashboardUserSafeError | undefined;
    let stopFetching = false;

    for (const [country, { keywords, scopes }] of countries) {
      for (const batch of chunkArray([...keywords], ASO_MAX_KEYWORDS)) {
        const terms = new Set(batch);
        const current = await runDashboardDbTask("matchingAppKeywordTargets", [
          filterKeywordScopes(scopes, (keyword) => terms.has(keyword)),
        ]);
        const busy = new Set<string>();
        for (const { app, scope } of current) {
          for (const { keyword } of scope.targets) {
            if (isKeywordBusy(app, metricKey(country, keyword))) busy.add(keyword);
          }
        }
        if (busy.size > 0) {
          failedCount += busy.size;
          batchError ??= { errorCode: "KEYWORD_BUSY", message: "Some keywords are already being updated. Try them again when that work finishes." };
        }
        const available = filterKeywordScopes(current, (keyword) => !busy.has(keyword));
        const selected = [...keywordNames(available)];
        if (selected.length === 0) continue;
        if (stopFetching) {
          failedCount += selected.length;
          continue;
        }
        const release = claimKeywordMetrics(available);
        try {
          const result = await withDashboardDbWrites(false, () => keywordPipelineService.forceRefresh(
            country, selected, authRecovery ? { authRecovery } : { allowInteractiveAuthRecovery: false }
          ), available);
          const active = keywordNames(await runDashboardDbTask("matchingAppKeywordTargets", [available]));
          const succeeded = new Set(result.items.map(({ keyword }) => normalizeKeyword(keyword)).filter((keyword) => active.has(keyword)));
          const failed = result.failedKeywords.filter(({ keyword }) => active.has(normalizeKeyword(keyword)));
          succeededCount += succeeded.size;
          failedCount += active.size - succeeded.size;
          searchAdsUnavailable ||= hasSearchAdsUnavailableFailure(failed);
        } catch (error) {
          const authFailed = isAsoAuthReauthRequiredError(error);
          if (!authFailed) {
            deps.reportError(error, { country, phase: "force-refresh-batch", keywordCount: selected.length });
          }
          failedCount += keywordNames(await runDashboardDbTask("matchingAppKeywordTargets", [available])).size;
          const failure = mapToDashboardUserSafeError(error, { fallback: "Failed to force refresh keywords" });
          stopFetching = authFailed || failure.errorCode === "PRIMARY_APP_ID_RECONFIGURE_REQUIRED";
          if (stopFetching || !batchError) {
            batchError = authFailed
              ? { errorCode: "AUTH_RECOVERY_FAILED", message: "Apple Search Ads sign-in failed. Sign in and retry the failed keywords." }
              : failure;
          }
        } finally {
          release();
        }
      }
    }
    const skippedCount = requestedCount - succeededCount - failedCount;
    return { ok: true, data: {
      requestedCount, succeededCount, failedCount,
      ...(skippedCount > 0 && { skippedCount }),
      ...(searchAdsUnavailable && { searchAdsUnavailable: true }),
      ...(batchError && { batchError }),
    } };
  }

  async function forceRefresh(input: ForceRefreshInput, authRecovery?: PopularityAuthRecovery): Promise<KeywordWorkflowResult<ForceRefreshResult>> {
    const { appId, country, selections } = input;
    const keywords = keywordPipelineService.normalizeKeywords(input.keywords);
    const invalid = selections ? undefined : validateKeywords(keywords, true);
    if (invalid) return invalid;
    if (forceRefreshInProgress) {
      return { ok: false, code: "FORCE_REFRESH_BUSY", message: "A force refresh is already running. Try again when it finishes." };
    }
    forceRefreshInProgress = true;
    let release: (() => void) | undefined;
    try {
      if (selections) return await forceRefreshSelections(selections, authRecovery);
      const { app, scope } = await captureForceRefreshSelection(input, keywords);
      release = claimKeywordMetrics([{ app, scope }]);
      const result = await withDashboardDbWrites(false, () =>
        keywordPipelineService.forceRefresh(country, scope.targets.map(({ keyword }) => keyword), authRecovery ? { authRecovery } : { allowInteractiveAuthRecovery: false }), app, scope
      );
      const active = await runDashboardDbTask("matchingKeywordTargets", [appId, scope], { app });
      const activeKeywords = new Set(active.map(({ keyword }) => keyword));
      const succeeded = result.items.filter(({ keyword }) => activeKeywords.has(normalizeKeyword(keyword)));
      const failed = result.failedKeywords.filter(({ keyword }) => activeKeywords.has(normalizeKeyword(keyword)));
      const skippedCount = keywords.length - active.length;
      return {
        ok: true,
        data: {
          requestedCount: keywords.length,
          succeededCount: succeeded.length,
          failedCount: failed.length,
          ...(skippedCount > 0 && { skippedCount }),
          ...(hasSearchAdsUnavailableFailure(failed) && { searchAdsUnavailable: true }),
        },
      };
    } catch (error) {
      if (isAsoAuthReauthRequiredError(error)) return authRequired(error);
      throw error;
    } finally {
      release?.();
      forceRefreshInProgress = false;
    }
  }

  async function enrichAcceptedAdd(app: AppTarget, scope: KeywordTargets, items: PendingKeywordPopularityItem[]) {
    const { country } = scope;
    try {
      await withDashboardDbWrites(true, () => keywordPipelineService.enrichAndPersist(country, items), app, scope);
    } catch (error) {
      if (isAppChangedError(error)) return;
      await withDashboardDbWrites(true, () =>
        keywordPipelineService.persistBackgroundEnrichmentCrashFailures(country, items, error), app, scope
      );
      deps.reportError(error, {
        country, itemCount: items.length, phase: "background-enrichment",
      });
      logger.error(`ASO dashboard enrichment failed for ${items.length} keyword(s).`);
    }
  }

  async function refreshAcceptedOrder(app: AppTarget, scope: KeywordTargets, keywords: string[]) {
    const { country } = scope;
    try {
      await withDashboardDbWrites(true, () => keywordPipelineService.refreshOrder(country, keywords), app, scope);
    } catch (error) {
      if (isAppChangedError(error)) return;
      deps.reportError(error, {
        country, keywordCount: keywords.length, phase: "background-order-refresh",
      });
      logger.error(`ASO dashboard order refresh failed for ${keywords.length} keyword(s).`);
    }
  }

  async function add(input: AddKeywordsInput, authRecovery?: PopularityAuthRecovery): Promise<KeywordWorkflowResult<AddCounts & BatchDetails> & { backgroundDone?: Promise<void> }> {
    const { appId, instanceId, country } = input;
    const keywords = keywordPipelineService.normalizeKeywords(input.keywords);
    const invalid = validateKeywords(keywords, true);
    if (invalid) return invalid;
    if (appId === DEFAULT_RESEARCH_APP_ID && instanceId === undefined && !getOwnedAppById(appId)) {
      await runDashboardDbTask("ensureDefaultResearchAppExists", []);
    }
    const app = resolveAppTarget(appId, instanceId);
    const snapshot = await runDashboardDbTask("readKeywordTargets", [appId, country, keywords], { app });
    const candidates = snapshot.filter(({ associationId }) => associationId === null);
    const targets = candidates.filter(({ keyword, removalId }) => !input.removalIds ||
      (Object.prototype.hasOwnProperty.call(input.removalIds, keyword) && input.removalIds[keyword] === removalId));
    const canceledCount = candidates.length - targets.length;
    if (targets.length === 0) {
      return {
        ok: true,
        data: { cachedCount: 0, pendingCount: 0, failedCount: 0, ...(canceledCount > 0 && { skippedCount: canceledCount }) },
      };
    }

    const removalIds = Object.fromEntries(targets.map(({ keyword, removalId }) => [keyword, removalId]));
    const scope = { country, targets };
    let release: (() => void) | undefined;
    let backgroundDone: Promise<void> | undefined;
    try {
      release = claimKeywordMetrics([{ app, scope }]);
      const keywordsToAdd = targets.map(({ keyword }) => keyword);
      const stage = await withDashboardDbWrites(false, () =>
        keywordPipelineService.runPopularityStage(country, keywordsToAdd, authRecovery ? { authRecovery } : { allowInteractiveAuthRecovery: false }), app, scope
      );
      const created = await runDashboardDbTask("commitKeywordAdd", [appId, scope], { app });
      const createdKeywords = new Set(created.map(({ keyword }) => keyword));
      const wasCreated = (keyword: string) => createdKeywords.has(normalizeKeyword(keyword));
      const hits = stage.hits.filter(({ keyword }) => wasCreated(keyword));
      const failedKeywords = stage.failedKeywords.filter(({ keyword }) => wasCreated(keyword));
      const pendingItems = stage.pendingItems.filter(({ keyword }) => wasCreated(keyword));
      const orderRefreshKeywords = stage.orderRefreshKeywords.filter(wasCreated);
      const skippedCount = canceledCount + targets.length - created.length;
      const backgroundScope = { country, targets: created };
      if (pendingItems.length > 0 || orderRefreshKeywords.length > 0) {
        const pendingAdd = { ...app, country };
        backgroundAdds.add(pendingAdd);
        // Let the caller send the acceptance response before starting background work.
        backgroundDone = setImmediate().then(async () => {
          const tasks: Promise<void>[] = [];
          if (pendingItems.length > 0) tasks.push(enrichAcceptedAdd(app, backgroundScope, pendingItems));
          if (orderRefreshKeywords.length > 0) tasks.push(refreshAcceptedOrder(app, backgroundScope, orderRefreshKeywords));
          const results = await Promise.allSettled(tasks);
          for (const result of results) {
            if (result.status !== "rejected" || isAppChangedError(result.reason)) continue;
            deps.reportError(result.reason, {
              appId, country, phase: "background-keyword-persistence",
            });
          }
        }).finally(() => {
          backgroundAdds.delete(pendingAdd);
          release?.();
        });
      }
      return {
        ok: true,
        data: {
          cachedCount: hits.length,
          pendingCount: pendingItems.length + orderRefreshKeywords.length,
          failedCount: failedKeywords.length,
          ...(skippedCount > 0 && { skippedCount }),
          ...(hasSearchAdsUnavailableFailure(failedKeywords) && { searchAdsUnavailable: true }),
        },
        backgroundDone,
      };
    } catch (error) {
      if (isAsoAuthReauthRequiredError(error)) return authRequired(error, { removalIds });
      throw error;
    } finally {
      // Once an add is accepted, its claim lasts through enrichment and failure persistence.
      if (!backgroundDone) release?.();
    }
  }

  async function remove(input: SelectedKeywordsInput): Promise<KeywordWorkflowResult<{ removedCount: number; skippedCount?: number }>> {
    const { appId, instanceId, country, associationIds } = input;
    const keywords = keywordPipelineService.normalizeKeywords(input.keywords);
    const invalid = validateKeywords(keywords, false);
    if (invalid) return invalid;
    const app = resolveAppTarget(appId, instanceId);
    const { removedCount, acceptedKeywords } = await runDashboardDbTask(
      "commitKeywordRemoval", [appId, country, keywords, associationIds], { app }
    );
    for (const keyword of acceptedKeywords) {
      const key = metricKey(country, keyword);
      const owners = metricWork.get(key);
      if (!owners) continue;
      for (let index = owners.length - 1; index >= 0; index--) {
        if (owners[index].appId === appId && owners[index].instanceId === app.instanceId) owners.splice(index, 1);
      }
      if (owners.length === 0) metricWork.delete(key);
    }
    const skippedCount = keywords.length - acceptedKeywords.length;
    return { ok: true, data: { removedCount, ...(skippedCount > 0 && { skippedCount }) } };
  }

  return { retryFailed, forceRefresh, add, remove, hasPendingAdd };
}
