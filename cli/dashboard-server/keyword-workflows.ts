import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { getOwnedAppById } from "../db/owned-apps";
import { normalizeKeyword } from "../domain/keywords/policy";
import { isAsoAuthReauthRequiredError } from "../services/keywords/aso-popularity-service";
import { keywordPipelineService, type PendingKeywordPopularityItem } from "../services/keywords/keyword-pipeline-service";
import { ASO_MAX_KEYWORDS, ASO_MAX_KEYWORDS_PER_REQUEST_ERROR } from "../shared/aso-keyword-limits";
import { hasSearchAdsUnavailableFailure } from "../shared/aso-keyword-utils";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import { logger } from "../utils/logger";
import { isAppChangedError, resolveAppTarget, type AppTarget } from "./app-target";
import { runDashboardDbTask, withDashboardDbWrites } from "./dashboard-db";
import type { KeywordTargets } from "./keyword-targets";

export type KeywordAppInput = { appId: string; instanceId?: string; country: string };
type KeywordBatchInput = KeywordAppInput & { keywords: string[] };
export type AddKeywordsInput = KeywordBatchInput & { removalIds?: Record<string, string | null> };
export type SelectedKeywordsInput = KeywordBatchInput & { associationIds?: Record<string, string> };
export type RetryKeywordsInput = KeywordAppInput & { retryResumeId?: string };

type AuthResumeDetails = { removalIds?: Record<string, string | null>; retryResumeId?: string };
type KeywordWorkflowFailure = { ok: false; message: string } & (
  | { code: "INVALID_REQUEST" | "RETRY_CHANGED" | "FORCE_REFRESH_BUSY" }
  | ({ code: "AUTH_REQUIRED" } & AuthResumeDetails)
  | ({ code: "AUTH_IN_PROGRESS"; operationId: string } & AuthResumeDetails)
);
export type KeywordWorkflowResult<T> = { ok: true; data: T } | KeywordWorkflowFailure;

type AddCounts = { cachedCount: number; pendingCount: number; failedCount: number };
type RetryCounts = { retriedCount: number; succeededCount: number; failedCount: number };
type ForceRefreshCounts = { requestedCount: number; succeededCount: number; failedCount: number };
type BatchDetails = { skippedCount?: number; searchAdsUnavailable?: true };

type BackgroundErrorDetails = { country: string } & (
  | { phase: "background-enrichment"; itemCount: number }
  | { phase: "background-order-refresh"; keywordCount: number }
  | { phase: "background-keyword-persistence"; appId: string }
);

type KeywordWorkflowDeps = {
  activeDashboardAuthId: () => string | null;
  reportBackgroundError: (error: unknown, details: BackgroundErrorDetails) => void;
};

function validateKeywords(keywords: string[], enforceBatchLimit: boolean): KeywordWorkflowFailure | undefined {
  if (keywords.length === 0) {
    return { ok: false, code: "INVALID_REQUEST", message: "Please provide at least one keyword." };
  }
  if (enforceBatchLimit && keywords.length > ASO_MAX_KEYWORDS) {
    return { ok: false, code: "INVALID_REQUEST", message: ASO_MAX_KEYWORDS_PER_REQUEST_ERROR };
  }
}

function authRequired(details: AuthResumeDetails = {}): KeywordWorkflowFailure {
  return {
    ok: false,
    code: "AUTH_REQUIRED",
    message: "Apple Search Ads session expired. Reauthenticate from the dashboard and retry.",
    ...details,
  };
}

function authInProgress(operationId: string, details: AuthResumeDetails = {}): KeywordWorkflowFailure {
  return {
    ok: false,
    code: "AUTH_IN_PROGRESS",
    message: "Reauthentication is in progress. Finish it and retry.",
    operationId,
    ...details,
  };
}

const metricKey = (country: string, keyword: string) => JSON.stringify([country, keyword]);

export function createKeywordWorkflows(deps: KeywordWorkflowDeps) {
  const metricWork = new Map<string, AppTarget>();
  let forceRefreshInProgress = false;
  // Keep large retry selections server-side so a resume request stays small.
  const pendingRetries = new Map<string, { app: AppTarget; scope: KeywordTargets }>();

  function rememberRetry(app: AppTarget, scope: KeywordTargets): string {
    const id = randomUUID();
    pendingRetries.set(id, { app, scope });
    if (pendingRetries.size > 32) {
      const oldest = pendingRetries.keys().next();
      if (!oldest.done) pendingRetries.delete(oldest.value);
    }
    return id;
  }

  function claimKeywordMetrics(app: AppTarget, scope: KeywordTargets): () => void {
    const keys = scope.targets.map(({ keyword }) => metricKey(scope.country, keyword));
    const busy = keys.some((key) => {
      const owner = metricWork.get(key);
      return owner && (owner.appId !== app.appId || owner.instanceId === app.instanceId);
    });
    if (busy) {
      throw Object.assign(new Error("Some of these keywords are already being updated. Try again when that work finishes."), {
        code: "KEYWORD_BUSY",
      });
    }
    const owner = { ...app };
    for (const key of keys) metricWork.set(key, owner);
    return () => {
      for (const key of keys) {
        if (metricWork.get(key) === owner) metricWork.delete(key);
      }
    };
  }

  async function retryFailed({ appId, instanceId, country, retryResumeId }: RetryKeywordsInput): Promise<KeywordWorkflowResult<RetryCounts & BatchDetails>> {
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
      const operationId = deps.activeDashboardAuthId();
      if (operationId && scope.targets.length > 0) {
        return authInProgress(operationId, { retryResumeId: retryResumeId ?? rememberRetry(app, scope) });
      }

      const failedByKeyword = new Map(failedTargets.map((target) => [target.keyword, target.associationId]));
      const active = saved
        ? { country, targets: scope.targets.filter((target) => failedByKeyword.get(target.keyword) === target.associationId) }
        : scope;
      release = claimKeywordMetrics(app, active);
      if (retryResumeId !== undefined && !pendingRetries.delete(retryResumeId)) {
        return { ok: false, code: "RETRY_CHANGED", message: "This keyword retry has already resumed." };
      }
      const retryResult = await withDashboardDbWrites(false, () =>
        keywordPipelineService.retryKeywordMetrics(country, active.targets.map(({ keyword }) => keyword)), app, active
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
      if (scope && isAsoAuthReauthRequiredError(error)) return authRequired({ retryResumeId: rememberRetry(app, scope) });
      throw error;
    } finally {
      release?.();
    }
  }

  async function forceRefresh(input: SelectedKeywordsInput): Promise<KeywordWorkflowResult<ForceRefreshCounts & BatchDetails>> {
    const { appId, instanceId, country, associationIds } = input;
    const keywords = keywordPipelineService.normalizeKeywords(input.keywords);
    const invalid = validateKeywords(keywords, true);
    if (invalid) return invalid;
    if (forceRefreshInProgress) {
      return { ok: false, code: "FORCE_REFRESH_BUSY", message: "A force refresh is already running. Try again when it finishes." };
    }
    const operationId = deps.activeDashboardAuthId();
    if (operationId) return authInProgress(operationId);

    const app = resolveAppTarget(appId, instanceId);
    forceRefreshInProgress = true;
    let release: (() => void) | undefined;
    try {
      const snapshot = await runDashboardDbTask("readKeywordTargets", [appId, country, keywords], { app });
      const targets = snapshot.filter(({ keyword, associationId }) => associationId !== null &&
        (!Object.prototype.hasOwnProperty.call(associationIds ?? {}, keyword) || associationIds?.[keyword] === associationId));
      const scope = { country, targets };
      release = claimKeywordMetrics(app, scope);
      const result = await withDashboardDbWrites(false, () =>
        keywordPipelineService.forceRefresh(country, targets.map(({ keyword }) => keyword), {
          allowInteractiveAuthRecovery: false,
        }), app, scope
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
      if (isAsoAuthReauthRequiredError(error)) return authRequired();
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
      deps.reportBackgroundError(error, {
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
      deps.reportBackgroundError(error, {
        country, keywordCount: keywords.length, phase: "background-order-refresh",
      });
      logger.error(`ASO dashboard order refresh failed for ${keywords.length} keyword(s).`);
    }
  }

  async function add(input: AddKeywordsInput): Promise<KeywordWorkflowResult<AddCounts & BatchDetails> & { backgroundDone?: Promise<void> }> {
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
    const operationId = deps.activeDashboardAuthId();
    if (operationId) return authInProgress(operationId, { removalIds });

    const scope = { country, targets };
    let release: (() => void) | undefined;
    let backgroundDone: Promise<void> | undefined;
    try {
      release = claimKeywordMetrics(app, scope);
      const keywordsToAdd = targets.map(({ keyword }) => keyword);
      const stage = await withDashboardDbWrites(false, () =>
        keywordPipelineService.runPopularityStage(country, keywordsToAdd, { allowInteractiveAuthRecovery: false }), app, scope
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
        // Let the caller send the acceptance response before starting background work.
        backgroundDone = setImmediate().then(async () => {
          const tasks: Promise<void>[] = [];
          if (pendingItems.length > 0) tasks.push(enrichAcceptedAdd(app, backgroundScope, pendingItems));
          if (orderRefreshKeywords.length > 0) tasks.push(refreshAcceptedOrder(app, backgroundScope, orderRefreshKeywords));
          const results = await Promise.allSettled(tasks);
          for (const result of results) {
            if (result.status !== "rejected" || isAppChangedError(result.reason)) continue;
            deps.reportBackgroundError(result.reason, {
              appId, country, phase: "background-keyword-persistence",
            });
          }
        }).finally(release);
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
      if (isAsoAuthReauthRequiredError(error)) return authRequired({ removalIds });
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
      const owner = metricWork.get(key);
      if (owner?.appId === appId && owner.instanceId === app.instanceId) metricWork.delete(key);
    }
    const skippedCount = keywords.length - acceptedKeywords.length;
    return { ok: true, data: { removedCount, ...(skippedCount > 0 && { skippedCount }) } };
  }

  return { retryFailed, forceRefresh, add, remove };
}
