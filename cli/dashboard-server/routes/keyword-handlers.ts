import { randomUUID } from "node:crypto";
import * as http from "http";
import { logger } from "../../utils/logger";
import { listAppKeywordPositionHistory } from "../../db/app-keyword-position-history";
import { runDashboardDbTask, withDashboardDbWrites } from "../dashboard-db";
import { sendJsonBody } from "../http-utils";
import { keywordPipelineService } from "../../services/keywords/keyword-pipeline-service";
import { isAsoAuthReauthRequiredError } from "../../services/keywords/aso-popularity-service";
import { DEFAULT_RESEARCH_APP_ID } from "../../shared/aso-research";
import { hasSearchAdsUnavailableFailure } from "../../shared/aso-keyword-utils";
import {
  ASO_MAX_KEYWORDS,
  ASO_MAX_KEYWORDS_PER_REQUEST_ERROR,
} from "../../shared/aso-keyword-limits";
import { normalizeCountry, normalizeKeyword } from "../../domain/keywords/policy";
import type { AsoRouteDeps } from "./aso-route-types";
import { getOwnedAppById } from "../../db/owned-apps";
import { isAppChangedError, resolveAppTarget, type AppTarget } from "../app-target";
import type { KeywordTargets } from "../keyword-targets";

export function createKeywordHandlers(deps: AsoRouteDeps) {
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
  const metricKey = (country: string, keyword: string) => JSON.stringify([country, keyword]);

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

  async function captureKeywordEdit(app: AppTarget, country: string, keyword: string, associationId?: string) {
    const [target] = await runDashboardDbTask("readKeywordTargets", [app.appId, country, [keyword]], { app });
    if (associationId !== undefined && associationId !== target.associationId) {
      throw Object.assign(new Error("This keyword was removed or re-added. Reload its page and try again."), {
        code: "KEYWORD_CHANGED",
      });
    }
    return target.associationId === null ? undefined : { country, targets: [target] };
  }

  async function handleApiAsoKeywordsPost(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: string;
      instanceId?: string;
      keywords?: string[];
      country?: string;
      removalIds?: Record<string, string | null>;
    }>(req, res);
    if (!body) {
      return;
    }
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const rawKeywords = body.keywords ?? [];
    const keywords = keywordPipelineService.normalizeKeywords(rawKeywords);
    const country = normalizeCountry(body.country);
    const startedAt = Date.now();
    if (keywords.length === 0) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide at least one keyword."
      );
      return;
    }
    if (keywords.length > ASO_MAX_KEYWORDS) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        ASO_MAX_KEYWORDS_PER_REQUEST_ERROR
      );
      return;
    }
    if (appId === DEFAULT_RESEARCH_APP_ID && body.instanceId === undefined && !getOwnedAppById(appId)) {
      await runDashboardDbTask("ensureDefaultResearchAppExists", []);
    }
    const app = resolveAppTarget(appId, body.instanceId);
    const snapshot = await runDashboardDbTask("readKeywordTargets", [appId, country, keywords], { app });
    const candidates = snapshot.filter(({ associationId }) => associationId === null);
    const targets = candidates.filter(({ keyword, removalId }) =>
      !body.removalIds || (Object.prototype.hasOwnProperty.call(body.removalIds, keyword) && body.removalIds[keyword] === removalId));
    const keywordsToAdd = targets.map(({ keyword }) => keyword);
    const removalIds = Object.fromEntries(targets.map(({ keyword, removalId }) => [keyword, removalId]));
    const scope = { country, targets };
    const canceledCount = candidates.length - targets.length;
    logger.debug("[aso-dashboard] request", {
      method: "POST",
      path: "/api/aso/keywords",
      appId,
      country,
      keywordCount: keywordsToAdd.length,
      requestedKeywordCount: keywords.length,
    });

    if (keywordsToAdd.length === 0) {
      deps.sendJson(res, 201, {
        success: true,
        data: {
          cachedCount: 0,
          pendingCount: 0,
          failedCount: 0,
          ...(canceledCount > 0 && { skippedCount: canceledCount }),
        },
      });
      logger.debug("[aso-dashboard] response", {
        method: "POST",
        path: "/api/aso/keywords",
        status: 201,
        durationMs: Date.now() - startedAt,
        cachedCount: 0,
        pendingCount: 0,
        skippedExistingCount: keywords.length,
      });
      return;
    }

    const operationId = deps.activeDashboardAuthId();
    if (operationId) {
      deps.sendJson(res, 409, {
        success: false,
        errorCode: "AUTH_IN_PROGRESS",
        error: "Reauthentication is in progress. Finish it and retry.",
        operationId,
        removalIds,
      });
      return;
    }

    let release: (() => void) | undefined;
    let backgroundOwnsClaim = false;
    try {
      release = claimKeywordMetrics(app, scope);
      const stage =
        await withDashboardDbWrites(false, () =>
          keywordPipelineService.runPopularityStage(country, keywordsToAdd, {
            allowInteractiveAuthRecovery: false,
          }),
          app,
          scope
        );
      const created = await runDashboardDbTask("commitKeywordAdd", [appId, scope], { app });
      const createdKeywords = new Set(created.map(({ keyword }) => keyword));
      const wasCreated = (keyword: string) => createdKeywords.has(normalizeKeyword(keyword));
      const hits = stage.hits.filter(({ keyword }) => wasCreated(keyword));
      const failedKeywords = stage.failedKeywords.filter(({ keyword }) => wasCreated(keyword));
      const pendingItems = stage.pendingItems.filter(({ keyword }) => wasCreated(keyword));
      const orderRefreshKeywords = stage.orderRefreshKeywords.filter(wasCreated);
      const pendingCount = pendingItems.length + orderRefreshKeywords.length;
      const skippedCount = canceledCount + targets.length - created.length;
      const backgroundScope = { country, targets: created };

      deps.sendJson(res, 201, {
        success: true,
        data: {
          cachedCount: hits.length,
          pendingCount,
          failedCount: failedKeywords.length,
          ...(skippedCount > 0 && { skippedCount }),
          ...(hasSearchAdsUnavailableFailure(failedKeywords) && { searchAdsUnavailable: true }),
        },
      });
      logger.debug("[aso-dashboard] response", {
        method: "POST",
        path: "/api/aso/keywords",
        status: 201,
        durationMs: Date.now() - startedAt,
        cachedCount: hits.length,
        pendingCount,
        failedCount: failedKeywords.length,
      });

      if (pendingItems.length > 0 || orderRefreshKeywords.length > 0) {
        const backgroundTasks: Array<Promise<unknown>> = [];

        if (pendingItems.length > 0) {
          logger.debug("[aso-dashboard] request -> local-backend", {
            method: "POST",
            path: "/aso/enrich",
            country,
            itemCount: pendingItems.length,
          });
          backgroundTasks.push(
            withDashboardDbWrites(
              true,
              () => keywordPipelineService.enrichAndPersist(country, pendingItems),
              app,
              backgroundScope
            )
              .catch(async (err) => {
                if (isAppChangedError(err)) return null;
                await withDashboardDbWrites(true, () =>
                  keywordPipelineService.persistBackgroundEnrichmentCrashFailures(country, pendingItems, err),
                  app,
                  backgroundScope
                );
                deps.reportDashboardError(err, {
                  method: "POST",
                  path: "/aso/enrich",
                  country,
                  itemCount: pendingItems.length,
                  phase: "background-enrichment",
                });
                logger.debug("[aso-dashboard] response <- local-backend", {
                  method: "POST",
                  path: "/aso/enrich",
                  status: 500,
                  country,
                  error: err instanceof Error ? err.message : String(err),
                });
                const message = err instanceof Error ? err.message : String(err);
                logger.error(
                  `ASO dashboard enrichment failed for ${pendingItems.length} keyword(s): ${message}`
                );
                return null;
              })
              .then((items) => {
                if (!items) return null;
                logger.debug("[aso-dashboard] response <- local-backend", {
                  method: "POST",
                  path: "/aso/enrich",
                  status: 200,
                  country,
                  itemCount: items.items.length,
                  failedCount: items.failedKeywords.length,
                });
                return items;
              })
          );
        }

        if (orderRefreshKeywords.length > 0) {
          logger.debug("[aso-dashboard] request -> local-backend", {
            method: "POST",
            path: "/aso/order-refresh",
            country,
            keywordCount: orderRefreshKeywords.length,
          });
          backgroundTasks.push(
            withDashboardDbWrites(true, () =>
              keywordPipelineService.refreshOrder(country, orderRefreshKeywords),
              app,
              backgroundScope
            )
              .catch((err) => {
                if (isAppChangedError(err)) return null;
                deps.reportDashboardError(err, {
                  method: "POST",
                  path: "/aso/order-refresh",
                  country,
                  keywordCount: orderRefreshKeywords.length,
                  phase: "background-order-refresh",
                });
                logger.debug("[aso-dashboard] response <- local-backend", {
                  method: "POST",
                  path: "/aso/order-refresh",
                  status: 500,
                  country,
                  error: err instanceof Error ? err.message : String(err),
                });
                const message = err instanceof Error ? err.message : String(err);
                logger.error(
                  `ASO dashboard order refresh failed for ${orderRefreshKeywords.length} keyword(s): ${message}`
                );
                return null;
              })
              .then((items) => {
                if (!items) return null;
                logger.debug("[aso-dashboard] response <- local-backend", {
                  method: "POST",
                  path: "/aso/order-refresh",
                  status: 200,
                  country,
                  keywordCount: items.length,
                });
                return items;
              })
          );
        }

        backgroundOwnsClaim = true;
        void Promise.allSettled(backgroundTasks).then((results) => {
          const failure = results.find((result) => result.status === "rejected");
          if (!failure) return;
          const error = failure.reason;
          if (isAppChangedError(error)) return;
          deps.reportDashboardError(error, {
            method: "POST",
            path: "/api/aso/keywords",
            appId,
            country,
            phase: "background-keyword-persistence",
          });
        }).finally(release);
      }
    } catch (err) {
      if (isAsoAuthReauthRequiredError(err)) {
        deps.sendJson(res, 401, {
          success: false,
          errorCode: "AUTH_REQUIRED",
          error: "Apple Search Ads session expired. Reauthenticate from the dashboard and retry.",
          removalIds,
        });
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      const publicError = deps.toUserSafeError(err, "Failed to add keywords");
      const responseStatus = deps.statusForDashboardErrorCode(publicError.errorCode);
      deps.reportDashboardError(err, {
        method: "POST",
        path: "/api/aso/keywords",
        appId,
        country,
        keywordCount: keywords.length,
      });
      logger.debug("[aso-dashboard] response", {
        method: "POST",
        path: "/api/aso/keywords",
        status: responseStatus,
        durationMs: Date.now() - startedAt,
        error: message,
      });
      deps.sendApiError(
        res,
        responseStatus,
        publicError.errorCode,
        publicError.message
      );
    } finally {
      if (!backgroundOwnsClaim) release?.();
    }
  }

  async function handleApiAsoKeywordsDelete(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: string;
      instanceId?: string;
      keywords?: string[];
      country?: string;
      associationIds?: Record<string, string>;
    }>(req, res);
    if (!body) {
      return;
    }
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const keywords = keywordPipelineService.normalizeKeywords(body.keywords ?? []);
    const country = normalizeCountry(body.country);
    const startedAt = Date.now();
    logger.debug("[aso-dashboard] request", {
      method: "DELETE",
      path: "/api/aso/keywords",
      appId,
      country,
      keywordCount: keywords.length,
    });
    if (keywords.length === 0) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide at least one keyword."
      );
      return;
    }
    const app = resolveAppTarget(appId, body.instanceId);
    try {
      const { removedCount, acceptedKeywords } = await runDashboardDbTask(
        "commitKeywordRemoval", [appId, country, keywords, body.associationIds], { app }
      );
      for (const keyword of acceptedKeywords) {
        const key = metricKey(country, keyword);
        const owner = metricWork.get(key);
        if (owner?.appId === appId && owner.instanceId === app.instanceId) metricWork.delete(key);
      }
      const skippedCount = keywords.length - acceptedKeywords.length;
      logger.debug("[aso-dashboard] response", {
        method: "DELETE",
        path: "/api/aso/keywords",
        status: 200,
        durationMs: Date.now() - startedAt,
        removedCount,
      });
      deps.sendJson(res, 200, {
        success: true, data: { removedCount, ...(skippedCount > 0 && { skippedCount }) },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const publicError = deps.toUserSafeError(err, "Failed to delete keywords");
      const responseStatus = deps.statusForDashboardErrorCode(publicError.errorCode);
      deps.reportDashboardError(err, {
        method: "DELETE",
        path: "/api/aso/keywords",
        appId,
        country,
        keywordCount: keywords.length,
      });
      logger.debug("[aso-dashboard] response", {
        method: "DELETE",
        path: "/api/aso/keywords",
        status: responseStatus,
        durationMs: Date.now() - startedAt,
        error: message,
      });
      deps.sendApiError(
        res,
        responseStatus,
        publicError.errorCode,
        publicError.message
      );
    }
  }

  async function handleApiAsoKeywordsRetryFailedPost(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: string; instanceId?: string; country?: string; retryResumeId?: string;
    }>(req, res);
    if (!body) return;
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const country = normalizeCountry(body.country);
    const app = resolveAppTarget(appId, body.instanceId);
    const saved = body.retryResumeId === undefined ? undefined : pendingRetries.get(body.retryResumeId);
    if (body.retryResumeId !== undefined &&
        (!saved || saved.app.appId !== appId || saved.app.instanceId !== app.instanceId || saved.scope.country !== country)) {
      deps.sendApiError(res, 409, "RETRY_CHANGED", "This keyword retry has expired or already resumed. Select Refresh failed keywords to try again.");
      return;
    }

    let release: (() => void) | undefined;
    let scope = saved?.scope;
    try {
      const failedTargets = await runDashboardDbTask("readFailedKeywordTargets", [appId, country], { app });
      scope ??= { country, targets: failedTargets };
      const operationId = deps.activeDashboardAuthId();
      if (operationId && scope.targets.length > 0) {
        deps.sendJson(res, 409, {
          success: false,
          errorCode: "AUTH_IN_PROGRESS",
          error: "Reauthentication is in progress. Finish it and retry.",
          operationId,
          retryResumeId: body.retryResumeId ?? rememberRetry(app, scope),
        });
        return;
      }

      const failedByKeyword = new Map(failedTargets.map((target) => [target.keyword, target.associationId]));
      const active = saved
        ? { country, targets: scope.targets.filter((target) => failedByKeyword.get(target.keyword) === target.associationId) }
        : scope;
      release = claimKeywordMetrics(app, active);
      if (body.retryResumeId !== undefined && !pendingRetries.delete(body.retryResumeId)) {
        deps.sendApiError(res, 409, "RETRY_CHANGED", "This keyword retry has already resumed.");
        return;
      }
      const retryResult = await withDashboardDbWrites(false, () =>
        keywordPipelineService.retryKeywordMetrics(country, active.targets.map(({ keyword }) => keyword)),
        app,
        active
      );
      const retried = {
        country,
        targets: active.targets.filter(({ keyword }) => retryResult.retriedKeywords.has(keyword)),
      };
      const result = await runDashboardDbTask("keywordRetryResult", [appId, retried], { app });
      const skippedCount = scope.targets.length - result.retriedCount;
      deps.sendJson(res, 200, {
        success: true,
        data: {
          ...result,
          ...(skippedCount > 0 && { skippedCount }),
          ...(result.failedCount > 0 && retryResult.searchAdsUnavailable && { searchAdsUnavailable: true }),
        },
      });
    } catch (error) {
      if (scope && isAsoAuthReauthRequiredError(error)) {
        deps.sendJson(res, 401, {
          success: false,
          errorCode: "AUTH_REQUIRED",
          error: "Apple Search Ads session expired. Reauthenticate from the dashboard and retry.",
          retryResumeId: rememberRetry(app, scope),
        });
        return;
      }
      deps.reportDashboardError(error, {
        method: "POST",
        path: "/api/aso/keywords/retry-failed",
        appId,
        country,
      });
      const publicError = deps.toUserSafeError(error, "Failed to retry failed keywords");
      deps.sendApiError(res, deps.statusForDashboardErrorCode(publicError.errorCode), publicError.errorCode, publicError.message);
    } finally {
      release?.();
    }
  }

  async function handleApiAsoKeywordsForceRefreshPost(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: string;
      instanceId?: string;
      keywords?: string[];
      country?: string;
      associationIds?: Record<string, string>;
    }>(req, res);
    if (!body) {
      return;
    }
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const keywords = keywordPipelineService.normalizeKeywords(body.keywords ?? []);
    const country = normalizeCountry(body.country);

    if (keywords.length === 0) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide at least one keyword."
      );
      return;
    }
    if (keywords.length > ASO_MAX_KEYWORDS) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        ASO_MAX_KEYWORDS_PER_REQUEST_ERROR
      );
      return;
    }
    if (forceRefreshInProgress) {
      deps.sendApiError(res, 409, "FORCE_REFRESH_BUSY", "A force refresh is already running. Try again when it finishes.");
      return;
    }
    const operationId = deps.activeDashboardAuthId();
    if (operationId) {
      deps.sendJson(res, 409, {
        success: false,
        errorCode: "AUTH_IN_PROGRESS",
        error: "Reauthentication is in progress. Finish it and retry.",
        operationId,
      });
      return;
    }

    const app = resolveAppTarget(appId, body.instanceId);
    forceRefreshInProgress = true;
    let release: (() => void) | undefined;
    try {
      const snapshot = await runDashboardDbTask("readKeywordTargets", [appId, country, keywords], { app });
      const targets = snapshot.filter(({ keyword, associationId }) =>
        associationId !== null &&
        (!Object.prototype.hasOwnProperty.call(body.associationIds ?? {}, keyword) || body.associationIds?.[keyword] === associationId));
      const scope = { country, targets };
      release = claimKeywordMetrics(app, scope);
      const result = await withDashboardDbWrites(false, () =>
        keywordPipelineService.forceRefresh(country, targets.map(({ keyword }) => keyword), {
          allowInteractiveAuthRecovery: false,
        }),
        app,
        scope
      );
      const active = await runDashboardDbTask("matchingKeywordTargets", [appId, scope], { app });
      const activeKeywords = new Set(active.map(({ keyword }) => keyword));
      const succeeded = result.items.filter(({ keyword }) => activeKeywords.has(normalizeKeyword(keyword)));
      const failed = result.failedKeywords.filter(({ keyword }) => activeKeywords.has(normalizeKeyword(keyword)));
      const skippedCount = keywords.length - active.length;
      deps.sendJson(res, 200, {
        success: true,
        data: {
          requestedCount: keywords.length,
          succeededCount: succeeded.length,
          failedCount: failed.length,
          ...(skippedCount > 0 && { skippedCount }),
          ...(hasSearchAdsUnavailableFailure(failed) && { searchAdsUnavailable: true }),
        },
      });
    } catch (error) {
      if (isAsoAuthReauthRequiredError(error)) {
        deps.sendApiError(
          res,
          401,
          "AUTH_REQUIRED",
          "Apple Search Ads session expired. Reauthenticate from the dashboard and retry."
        );
        return;
      }
      deps.reportDashboardError(error, {
        method: "POST",
        path: "/api/aso/keywords/force-refresh",
        appId,
        country,
        keywordCount: keywords.length,
      });
      const publicError = deps.toUserSafeError(
        error,
        "Failed to force refresh keywords"
      );
      deps.sendApiError(
        res,
        deps.statusForDashboardErrorCode(publicError.errorCode),
        publicError.errorCode,
        publicError.message
      );
    } finally {
      release?.();
      forceRefreshInProgress = false;
    }
  }

  async function handleApiAsoKeywordsNotesPatch(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: unknown;
      instanceId?: string;
      keyword?: unknown;
      associationId?: string;
      notes?: unknown;
      country?: string;
    }>(req, res);
    if (!body) return;
    const appId = typeof body.appId === "string" ? body.appId.trim() : "";
    const keyword = typeof body.keyword === "string" ? normalizeKeyword(body.keyword) : "";
    const country = normalizeCountry(body.country);
    if (!appId || !keyword || typeof body.notes !== "string") {
      deps.sendApiError(res, 400, "INVALID_REQUEST", "Please provide an appId, keyword, and text notes.");
      return;
    }
    const app = resolveAppTarget(appId, body.instanceId);
    const scope = await captureKeywordEdit(app, country, keyword, body.associationId);
    const updated = scope && await runDashboardDbTask(
      "setAppKeywordNotes", [appId, keyword, body.notes, country], { app, keywords: scope }
    );
    if (!updated) {
      deps.sendApiError(res, 404, "NOT_FOUND", "Keyword association was not found for this app.");
      return;
    }
    deps.sendJson(res, 200, {
      success: true,
      data: { appId, keyword, notes: body.notes },
    });
  }

  async function handleApiAsoKeywordsFavoritePost(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: string;
      instanceId?: string;
      keyword?: string;
      associationId?: string;
      isFavorite?: boolean;
      country?: string;
    }>(req, res);
    if (!body) {
      return;
    }
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const keyword = normalizeKeyword(body.keyword ?? "");
    const country = normalizeCountry(body.country);
    if (!keyword) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide a valid keyword."
      );
      return;
    }
    if (typeof body.isFavorite !== "boolean") {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide a valid favorite status."
      );
      return;
    }

    const app = resolveAppTarget(appId, body.instanceId);
    try {
      const scope = await captureKeywordEdit(app, country, keyword, body.associationId);
      const updated = scope && await runDashboardDbTask(
        "setAppKeywordFavorite", [appId, keyword, body.isFavorite, country], { app, keywords: scope }
      );
      if (!updated) {
        deps.sendApiError(
          res,
          404,
          "NOT_FOUND",
          "Keyword association was not found for this app."
        );
        return;
      }
      deps.sendJson(res, 200, {
        success: true,
        data: {
          appId,
          keyword,
          isFavorite: body.isFavorite,
        },
      });
    } catch (error) {
      const publicError = deps.toUserSafeError(
        error,
        "Failed to update keyword favorite status"
      );
      deps.sendApiError(
        res,
        deps.statusForDashboardErrorCode(publicError.errorCode),
        publicError.errorCode,
        publicError.message
      );
    }
  }

  function handleApiAsoKeywordHistoryGet(
    res: http.ServerResponse,
    query: Record<string, string>
  ): void {
    const appId = query.appId?.trim() ?? "";
    const normalizedKeyword = normalizeKeyword(query.keyword ?? "");
    const country = normalizeCountry(query.country);
    if (!appId || !normalizedKeyword) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide appId and keyword."
      );
      return;
    }

    const points = listAppKeywordPositionHistory(appId, normalizedKeyword, country)
      .map((row) => ({
        capturedAt: row.capturedAt,
        position: row.position,
      }))
      .filter((row): row is { capturedAt: string; position: number } =>
        typeof row.position === "number"
      );

    deps.sendJson(res, 200, {
      success: true,
      data: {
        appId,
        keyword: normalizedKeyword,
        points,
      },
    });
  }

  async function handleApiAsoKeywordsGet(
    res: http.ServerResponse,
    query: Record<string, string>
  ): Promise<void> {
    const country = normalizeCountry(query.country);
    const appId = query.appId?.trim() ?? "";
    if (appId !== "") {
      if (res.destroyed) return;
      const controller = new AbortController();
      const onClose = () => controller.abort();
      res.once("close", onClose);
      try {
        const body = await runDashboardDbTask("keywordPage", [country, appId, query], {
          signal: controller.signal,
          app: query.instanceId === undefined ? undefined : { appId, instanceId: query.instanceId },
        });
        if (!res.destroyed) sendJsonBody(res, 200, body);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        res.off("close", onClose);
      }
      return;
    }

    deps.sendApiError(
      res,
      400,
      "INVALID_REQUEST",
      "Please provide a valid appId."
    );
  }

  return {
    handleApiAsoKeywordsPost,
    handleApiAsoKeywordsDelete,
    handleApiAsoKeywordsFavoritePost,
    handleApiAsoKeywordsNotesPatch,
    handleApiAsoKeywordsForceRefreshPost,
    handleApiAsoKeywordsRetryFailedPost,
    handleApiAsoKeywordHistoryGet,
    handleApiAsoKeywordsGet,
  };
}
