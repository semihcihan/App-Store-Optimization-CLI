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
import { isAppChangedError, resolveAppTarget } from "../app-target";

export function createKeywordHandlers(deps: AsoRouteDeps) {
  async function handleApiAsoKeywordsPost(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: string;
      instanceId?: string;
      keywords?: string[];
      country?: string;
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
    const keywordsToAdd = await runDashboardDbTask("keywordsToAdd", [appId, country, keywords], { app });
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

    if (deps.isDashboardAuthInProgress()) {
      deps.sendApiError(
        res,
        409,
        "AUTH_IN_PROGRESS",
        "Reauthentication is in progress. Finish it in terminal and retry."
      );
      return;
    }

    try {
      const { hits, pendingItems, orderRefreshKeywords, failedKeywords } =
        await withDashboardDbWrites(false, () =>
          keywordPipelineService.runPopularityStage(country, keywordsToAdd, {
            allowInteractiveAuthRecovery: false,
          }),
          app
        );
      await runDashboardDbTask("createAppKeywords", [appId, keywordsToAdd, country], { app });
      const pendingCount = pendingItems.length + orderRefreshKeywords.length;

      deps.sendJson(res, 201, {
        success: true,
        data: {
          cachedCount: hits.length,
          pendingCount,
          failedCount: failedKeywords.length,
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
              app
            )
              .catch(async (err) => {
                if (isAppChangedError(err)) return null;
                await withDashboardDbWrites(true, () =>
                  keywordPipelineService.persistBackgroundEnrichmentCrashFailures(country, pendingItems, err),
                  app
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
              app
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

        void Promise.all(backgroundTasks).catch((error) => {
          if (isAppChangedError(error)) return;
          deps.reportDashboardError(error, {
            method: "POST",
            path: "/api/aso/keywords",
            appId,
            country,
            phase: "background-keyword-persistence",
          });
        });
      }
    } catch (err) {
      if (isAsoAuthReauthRequiredError(err)) {
        deps.sendApiError(
          res,
          401,
          "AUTH_REQUIRED",
          "Apple Search Ads session expired. Reauthenticate from the dashboard and retry."
        );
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
    }>(req, res);
    if (!body) {
      return;
    }
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const keywords = body.keywords ?? [];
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
      const removedCount = await runDashboardDbTask("deleteAppKeywords", [appId, keywords, country], { app });
      logger.debug("[aso-dashboard] response", {
        method: "DELETE",
        path: "/api/aso/keywords",
        status: 200,
        durationMs: Date.now() - startedAt,
        removedCount,
      });
      deps.sendJson(res, 200, { success: true, data: { removedCount } });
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
    const body = await deps.parseJsonBody<{ appId?: string; instanceId?: string; country?: string }>(
      req,
      res
    );
    if (!body) {
      return;
    }
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const country = normalizeCountry(body.country);

    if (deps.isDashboardAuthInProgress()) {
      deps.sendApiError(
        res,
        409,
        "AUTH_IN_PROGRESS",
        "Reauthentication is in progress. Finish it in terminal and retry."
      );
      return;
    }

    const app = resolveAppTarget(appId, body.instanceId);
    try {
      const retryResult = await withDashboardDbWrites(false, () =>
        keywordPipelineService.retryFailed(appId, country),
        app
      );
      resolveAppTarget(appId, app.instanceId);
      deps.sendJson(res, 200, {
        success: true,
        data: retryResult,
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
        path: "/api/aso/keywords/retry-failed",
        appId,
        country,
      });
      const publicError = deps.toUserSafeError(
        error,
        "Failed to retry failed keywords"
      );
      deps.sendApiError(
        res,
        deps.statusForDashboardErrorCode(publicError.errorCode),
        publicError.errorCode,
        publicError.message
      );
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
    if (deps.isDashboardAuthInProgress()) {
      deps.sendApiError(
        res,
        409,
        "AUTH_IN_PROGRESS",
        "Reauthentication is in progress. Finish it and retry."
      );
      return;
    }

    const app = resolveAppTarget(appId, body.instanceId);
    try {
      const result = await withDashboardDbWrites(false, () =>
        keywordPipelineService.forceRefresh(country, keywords, {
          allowInteractiveAuthRecovery: false,
        }),
        app
      );
      resolveAppTarget(appId, app.instanceId);
      deps.sendJson(res, 200, {
        success: true,
        data: {
          requestedCount: keywords.length,
          succeededCount: result.items.length,
          failedCount: result.failedKeywords.length,
          ...(hasSearchAdsUnavailableFailure(result.failedKeywords) && { searchAdsUnavailable: true }),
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
    const updated = await runDashboardDbTask("setAppKeywordNotes", [appId, keyword, body.notes, country], { app });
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
      isFavorite?: boolean;
      country?: string;
    }>(req, res);
    if (!body) {
      return;
    }
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const keyword = body.keyword?.trim() ?? "";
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
      const updated = await runDashboardDbTask("setAppKeywordFavorite", [appId, keyword, body.isFavorite, country], { app });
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
