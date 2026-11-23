import * as http from "http";
import * as path from "path";
import { logger } from "../utils/logger";
import { getOwnedAppById, listOwnedApps } from "../db/owned-apps";
import { useInitializedDatabase } from "../db/store";
import {
  initializeDashboardDatabase,
  runDashboardDbTask,
  withDashboardDbWrites,
} from "./dashboard-db";
import {
  keywordPipelineService,
} from "../services/keywords/keyword-pipeline-service";
import {
  asoAuthService,
} from "../services/auth/aso-auth-service";
import { isAsoAuthReauthRequiredError } from "../services/keywords/aso-popularity-service";
import {
  getConfiguredAsoAdamId,
  resolveAsoAdamId,
} from "../services/keywords/aso-adam-id-service";
import { reportBugsnagError } from "../services/telemetry/error-reporter";
import {
  mapToDashboardUserSafeError,
  statusForDashboardErrorCode,
  type DashboardErrorCode,
  type DashboardUserSafeError,
} from "../domain/errors/dashboard-errors";
import { DEFAULT_ASO_COUNTRY } from "../domain/keywords/policy";
import {
  createStartupRefreshManager,
  type StartupRefreshState,
} from "./startup-refresh-manager";
import {
  readDashboardSettings,
  updateDashboardSettings,
  type DashboardSettings,
} from "./dashboard-settings";
import {
  createAsoRouteHandlers,
} from "./routes/aso-routes";
import { sendApiError, sendJson, parseJsonBody } from "./http-utils";
import {
  resolveStaticPath,
  sendDashboardRuntimeConfig,
  sendStaticFile,
  staticFileExists,
} from "./static-files";
import { createDashboardAuthStateManager } from "./auth-state";
import { createDashboardSetupStateManager } from "./setup-state";
import { createAppsHandlers } from "./apps-handler";
import { fetchOwnedAppSnapshotsFromApi } from "./owned-app-details";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import { ASO_ENV } from "../shared/aso-env";
import { getPackageUpdateStatus } from "../services/runtime/version-check-service";
import {
  formatDashboardHttpUrl,
  getDashboardBrowserUrl,
  getDashboardExposureWarning,
} from "../shared/dashboard-network";
import type {
  AsoInteractivePrompt,
  AsoInteractivePromptResponse,
} from "../shared/aso-interactive-prompts";

const DEFAULT_APP_DOCS_HYDRATION_COUNTRY = DEFAULT_ASO_COUNTRY;
const DASHBOARD_PUBLIC_DIR = path.resolve(__dirname, "dashboard-public");
const DASHBOARD_RUNTIME_CONFIG_PATH = "/runtime-config.js";

let foregroundMutationCount = 0;

function toStringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function toDashboardOperation(
  method: string | undefined,
  path: string | undefined
): string | undefined {
  if (!method || !path) return undefined;
  return `${method.toUpperCase()} ${path.split("?")[0] || path}`;
}

function reportDashboardError(
  error: unknown,
  metadata: Record<string, unknown>
): void {
  const method = toStringValue(metadata.method);
  const path = toStringValue(metadata.path);
  const operation = toDashboardOperation(method, path);
  reportBugsnagError(error, {
    surface: "aso-dashboard-server",
    source: toStringValue(metadata.source) ?? "dashboard-server.runtime",
    operation: toStringValue(metadata.operation) ?? operation ?? "server-runtime",
    endpoint: toStringValue(metadata.endpoint) ?? path,
    ...metadata,
  });
}

function toUserSafeError(error: unknown, fallback: string): DashboardUserSafeError {
  return mapToDashboardUserSafeError(error, {
    fallback,
    isAuthReauthRequiredError: isAsoAuthReauthRequiredError,
  });
}

function beginForegroundMutation(): () => void {
  foregroundMutationCount += 1;
  let completed = false;
  return () => {
    if (completed) return;
    completed = true;
    foregroundMutationCount = Math.max(0, foregroundMutationCount - 1);
  };
}

async function runAsForegroundMutation<T>(
  operation: () => Promise<T>
): Promise<T> {
  const end = beginForegroundMutation();
  try {
    return await operation();
  } finally {
    end();
  }
}

function runAsForegroundMutationSync(operation: () => void): void {
  const end = beginForegroundMutation();
  try {
    operation();
  } finally {
    end();
  }
}

const startupRefreshManager = createStartupRefreshManager({
  country: DEFAULT_ASO_COUNTRY,
  loadCandidates: async (country, nowMs) => {
    const { id, count } = await runDashboardDbTask("refreshCandidates", [
      country,
      readDashboardSettings().includeResearchAppsInKeywordRefresh,
      nowMs,
    ]);
    return {
      count,
      readBatch: (offset, limit) =>
        runDashboardDbTask("refreshCandidateBatch", [id, offset, limit]),
      close: () => runDashboardDbTask("releaseRefreshCandidates", [id]),
    };
  },
  enrichKeywords: (country, items) =>
    withDashboardDbWrites(true, () => keywordPipelineService.refreshStartup(country, items)),
  isForegroundBusy: () => foregroundMutationCount > 0,
  reportError: (error, metadata) => {
    reportDashboardError(error, {
      ...metadata,
      context: "startup-refresh",
    });
  },
  isAuthReauthRequiredError: isAsoAuthReauthRequiredError,
});

function getStartupRefreshState(): StartupRefreshState {
  return startupRefreshManager.getState();
}

function startStartupRefresh(): void {
  startupRefreshManager.start();
}

function stopStartupRefresh(): void {
  startupRefreshManager.stop();
}

function startConfiguredKeywordRefresh(): void {
  const settings = readDashboardSettings();
  if (settings.refreshMode === "startup") {
    startStartupRefresh();
  }
}

const dashboardAuthStateManager = createDashboardAuthStateManager({
  reAuthenticate: (options) => asoAuthService.reAuthenticate(options),
  onError: (error) => {
    reportDashboardError(error, {
      method: "POST",
      path: "/api/aso/auth/start",
    });
  },
});

const dashboardSetupStateManager = createDashboardSetupStateManager({
  isSetupRequired: () => getConfiguredAsoAdamId() == null,
  resolvePrimaryAppId: (options) =>
    withDashboardDbWrites(false, () =>
      resolveAsoAdamId({
        allowPrompt: true,
        forcePrompt: options?.forcePrompt,
        promptHandler: options?.promptHandler,
      })
    ),
  onResolved: () => {
    startConfiguredKeywordRefresh();
  },
  onError: (error) => {
    reportDashboardError(error, {
      method: "POST",
      path: "/api/aso/setup/start",
    });
  },
});

function beginDashboardReauthentication(): boolean {
  return dashboardAuthStateManager.start();
}

function beginDashboardPrimaryAppSetup(options?: {
  forcePrompt?: boolean;
}): boolean {
  return dashboardSetupStateManager.start(options);
}

function getDashboardAuthState() {
  return dashboardAuthStateManager.getState();
}

function getDashboardSetupState() {
  return dashboardSetupStateManager.getState();
}

function parseQuery(url: string): Record<string, string> {
  const i = url.indexOf("?");
  if (i < 0) return {};
  const out: Record<string, string> = {};
  const search = new URLSearchParams(url.slice(i));
  search.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

function isTruthyQueryParam(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function getPendingPromptResponse(
  prompt: AsoInteractivePrompt | null,
  body: unknown
): AsoInteractivePromptResponse | null {
  if (!prompt || typeof body !== "object" || body == null) {
    return null;
  }

  const payload = body as Record<string, unknown>;
  const submittedKind =
    typeof payload.kind === "string" ? payload.kind : undefined;
  if (submittedKind !== prompt.kind) {
    return null;
  }

  switch (prompt.kind) {
    case "primary_app_id": {
      const adamId = toStringValue(payload.adamId);
      if (!adamId) return null;
      return { kind: "primary_app_id", adamId };
    }
    case "apple_credentials": {
      const appleId = toStringValue(payload.appleId);
      const password = toStringValue(payload.password);
      if (!appleId || !password) return null;
      return { kind: "apple_credentials", appleId, password };
    }
    case "remember_credentials": {
      if (typeof payload.remember !== "boolean") return null;
      return {
        kind: "remember_credentials",
        remember: payload.remember,
      };
    }
    case "two_factor_method":
    case "trusted_phone": {
      const value = toStringValue(payload.value);
      if (!value) return null;
      if (!prompt.choices.some((choice) => choice.value === value)) return null;
      return {
        kind: prompt.kind,
        value,
      };
    }
    case "verification_code": {
      const code = toStringValue(payload.code);
      if (!code) return null;
      const regex = new RegExp(`^\\d{${prompt.digits}}$`);
      if (!regex.test(code)) return null;
      return { kind: "verification_code", code };
    }
  }
}

const appsHandlers = createAppsHandlers({
  parseJsonBody,
  sendJson,
  sendApiError,
  reportDashboardError,
  fetchOwnedAppSnapshotsFromApi,
  hydrationCountry: DEFAULT_APP_DOCS_HYDRATION_COUNTRY,
});

function handleApiAsoAuthStatusGet(res: http.ServerResponse): void {
  sendJson(res, 200, { success: true, data: getDashboardAuthState() });
}

function handleApiAsoSetupStatusGet(res: http.ServerResponse): void {
  sendJson(res, 200, { success: true, data: getDashboardSetupState() });
}

function handleApiAsoRefreshStatusGet(res: http.ServerResponse): void {
  sendJson(res, 200, { success: true, data: getStartupRefreshState() });
}

function handleApiAsoRefreshStartPost(res: http.ServerResponse): void {
  startStartupRefresh();
  sendJson(res, 202, { success: true, data: getStartupRefreshState() });
}

function handleApiAsoRefreshStopPost(res: http.ServerResponse): void {
  stopStartupRefresh();
  sendJson(res, 202, { success: true, data: getStartupRefreshState() });
}

function handleApiDashboardSettingsGet(res: http.ServerResponse): void {
  sendJson(res, 200, { success: true, data: readDashboardSettings() });
}

async function handleApiDashboardSettingsPatch(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const body = await parseJsonBody(req, res);
  if (!body) return;
  if (typeof body !== "object" || Array.isArray(body)) {
    sendApiError(
      res,
      400,
      "INVALID_REQUEST",
      "Settings payload must be an object."
    );
    return;
  }

  const payload = body as Partial<Record<keyof DashboardSettings, unknown>>;
  const patch: Partial<DashboardSettings> = {};

  if ("includeResearchAppsInKeywordRefresh" in payload) {
    if (typeof payload.includeResearchAppsInKeywordRefresh !== "boolean") {
      sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "includeResearchAppsInKeywordRefresh must be a boolean."
      );
      return;
    }
    patch.includeResearchAppsInKeywordRefresh =
      payload.includeResearchAppsInKeywordRefresh;
  }

  if ("refreshMode" in payload) {
    if (payload.refreshMode !== "startup" && payload.refreshMode !== "manual") {
      sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "refreshMode must be startup or manual."
      );
      return;
    }
    patch.refreshMode = payload.refreshMode;
  }

  const settings = updateDashboardSettings(patch);
  sendJson(res, 200, { success: true, data: settings });
}

function handleApiAsoAuthStartPost(res: http.ServerResponse): void {
  if (!beginDashboardReauthentication()) {
    sendApiError(
      res,
      409,
      "AUTH_IN_PROGRESS",
      "Reauthentication is already in progress."
    );
    return;
  }

  sendJson(res, 202, { success: true, data: getDashboardAuthState() });
}

function handleApiAsoSetupStartPost(
  res: http.ServerResponse,
  query: Record<string, string>
): void {
  const forcePrompt = isTruthyQueryParam(query.force);
  if (!beginDashboardPrimaryAppSetup({ forcePrompt })) {
    const state = getDashboardSetupState();
    const errorCode =
      state.status === "in_progress" ? "SETUP_IN_PROGRESS" : "SETUP_NOT_REQUIRED";
    const statusCode = state.status === "in_progress" ? 409 : 409;
    sendApiError(
      res,
      statusCode,
      errorCode,
      errorCode === "SETUP_IN_PROGRESS"
        ? "Primary App ID setup is already in progress."
        : "Primary App ID setup is not required."
    );
    return;
  }

  sendJson(res, 202, { success: true, data: getDashboardSetupState() });
}

async function handleApiAsoAuthRespondPost(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const body = await parseJsonBody(req, res);
  if (!body) return;
  const state = getDashboardAuthState();
  const response = getPendingPromptResponse(state.pendingPrompt, body);
  if (!response || !dashboardAuthStateManager.submitPromptResponse(response)) {
    const currentState = getDashboardAuthState();
    if (currentState.status === "in_progress" && currentState.pendingPrompt == null) {
      sendJson(res, 202, { success: true, data: currentState });
      return;
    }
    sendApiError(
      res,
      400,
      "INVALID_PROMPT_RESPONSE",
      "Prompt response did not match the active authentication step."
    );
    return;
  }
  sendJson(res, 202, { success: true, data: getDashboardAuthState() });
}

async function handleApiAsoSetupRespondPost(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const body = await parseJsonBody(req, res);
  if (!body) return;
  const state = getDashboardSetupState();
  const response = getPendingPromptResponse(state.pendingPrompt, body);
  if (!response || !dashboardSetupStateManager.submitPromptResponse(response)) {
    const currentState = getDashboardSetupState();
    if (currentState.status === "in_progress" && currentState.pendingPrompt == null) {
      sendJson(res, 202, { success: true, data: currentState });
      return;
    }
    sendApiError(
      res,
      400,
      "INVALID_PROMPT_RESPONSE",
      "Prompt response did not match the active setup step."
    );
    return;
  }
  sendJson(res, 202, { success: true, data: getDashboardSetupState() });
}
const asoRouteHandlers = createAsoRouteHandlers({
  parseJsonBody,
  sendJson,
  sendApiError,
  reportDashboardError,
  toUserSafeError,
  statusForDashboardErrorCode: (errorCode) =>
    statusForDashboardErrorCode(errorCode as DashboardErrorCode),
  isDashboardAuthInProgress: () => dashboardAuthStateManager.isInProgress(),
  isTruthyQueryParam,
});

let databaseReady: Promise<void> | undefined;
function prepareDashboardDatabase(): Promise<void> {
  databaseReady ??= initializeDashboardDatabase()
    .then(() => useInitializedDatabase({ readonly: true, timeout: 0 }))
    .catch((error) => {
      databaseReady = undefined;
      throw error;
    });
  return databaseReady;
}

export function createServerRequestHandler(
  prepareDatabase?: () => Promise<void>
): http.RequestListener {
  return async (req, res) => {
    const url = req.url ?? "/";
    const [pathname] = url.split("?");
    try {
      const query = parseQuery(url);

      if (req.method === "GET" && pathname === "/") {
        sendStaticFile(res, path.join(DASHBOARD_PUBLIC_DIR, "index.html"));
        return;
      }

      if (req.method === "GET" && pathname === "/health") {
        sendJson(res, 200, { success: true });
        return;
      }

      if (req.method === "GET" && pathname === "/api/dashboard/version") {
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, { success: true, data: await getPackageUpdateStatus() });
        return;
      }

      if (req.method === "GET" && pathname === DASHBOARD_RUNTIME_CONFIG_PATH) {
        sendDashboardRuntimeConfig(
          res,
          process.env.NODE_ENV ?? "",
          process.env.BUGSNAG_API_KEY
        );
        return;
      }

      if (prepareDatabase && (
        pathname === "/api/apps" ||
        (pathname.startsWith("/api/aso/") &&
          pathname !== "/api/aso/auth/status" &&
          !(req.method === "GET" && pathname === "/api/aso/keywords") &&
          !pathname.startsWith("/api/aso/refresh/") &&
          pathname !== "/api/aso/refresh-status")
      )) {
        await prepareDatabase();
      }

      if (req.method === "GET" && pathname === "/api/apps") {
        if (!getOwnedAppById(DEFAULT_RESEARCH_APP_ID)) {
          await runDashboardDbTask("ensureDefaultResearchAppExists", []);
        }
        let apps = listOwnedApps(DEFAULT_APP_DOCS_HYDRATION_COUNTRY);
        const nowMs = Date.now();
        const refreshMaxAgeMs = ASO_ENV.ownedAppDocRefreshMaxAgeMs;
        const staleOwnedAppIds = apps
          .filter((app) => app.kind === "owned")
          .map((app) => {
            const fetchedAtMs = Date.parse(app.lastFetchedAt ?? "");
            if (!Number.isFinite(fetchedAtMs) || nowMs - fetchedAtMs >= refreshMaxAgeMs) {
              return app.id;
            }
            return null;
          })
          .filter((id): id is string => id != null);

        if (staleOwnedAppIds.length > 0) {
          try {
            const snapshots = await fetchOwnedAppSnapshotsFromApi(
              DEFAULT_APP_DOCS_HYDRATION_COUNTRY,
              staleOwnedAppIds
            );
            if (snapshots.length > 0) {
              await runDashboardDbTask(
                "upsertOwnedAppSnapshots",
                [DEFAULT_APP_DOCS_HYDRATION_COUNTRY, snapshots],
                { background: true }
              );
            }
            apps = listOwnedApps(DEFAULT_APP_DOCS_HYDRATION_COUNTRY);
          } catch (error) {
            reportDashboardError(error, {
              method: "GET",
              path: "/api/apps",
              phase: "owned-app-refresh",
              staleOwnedAppCount: staleOwnedAppIds.length,
            });
          }
        }
        const appLastAddedAt = await runDashboardDbTask("lastKeywordAddedAt", [DEFAULT_ASO_COUNTRY]);
        const payload = apps
          .map((app) => ({
            id: app.id,
            kind: app.kind,
            name: app.name,
            averageUserRating: app.averageUserRating,
            userRatingCount: app.userRatingCount,
            previousAverageUserRating: app.previousAverageUserRating,
            previousUserRatingCount: app.previousUserRatingCount,
            icon: app.icon,
            expiresAt: app.expiresAt,
            lastFetchedAt: app.lastFetchedAt,
            lastKeywordAddedAt: appLastAddedAt.get(app.id) ?? null,
          }))
          .sort((a, b) => {
            const ad = a.lastKeywordAddedAt ?? "";
            const bd = b.lastKeywordAddedAt ?? "";
            if (ad && bd && ad !== bd) return bd.localeCompare(ad);
            if (ad && !bd) return -1;
            if (!ad && bd) return 1;
            return a.name.localeCompare(b.name);
          });
        sendJson(res, 200, { success: true, data: payload });
        return;
      }

      if (req.method === "POST" && pathname === "/api/apps") {
        await runAsForegroundMutation(() =>
          appsHandlers.handleApiAppsPost(req, res)
        );
        return;
      }

      if (req.method === "DELETE" && pathname === "/api/apps") {
        await runAsForegroundMutation(() =>
          appsHandlers.handleApiAppsDelete(req, res)
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/aso/auth/status") {
        handleApiAsoAuthStatusGet(res);
        return;
      }

      if (req.method === "GET" && pathname === "/api/aso/setup/status") {
        handleApiAsoSetupStatusGet(res);
        return;
      }

      if (req.method === "GET" && pathname === "/api/aso/refresh-status") {
        handleApiAsoRefreshStatusGet(res);
        return;
      }

      if (req.method === "GET" && pathname === "/api/dashboard/settings") {
        handleApiDashboardSettingsGet(res);
        return;
      }

      if (req.method === "PATCH" && pathname === "/api/dashboard/settings") {
        await runAsForegroundMutation(() =>
          handleApiDashboardSettingsPatch(req, res)
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/refresh/start") {
        runAsForegroundMutationSync(() => {
          handleApiAsoRefreshStartPost(res);
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/refresh/stop") {
        runAsForegroundMutationSync(() => {
          handleApiAsoRefreshStopPost(res);
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/auth/start") {
        runAsForegroundMutationSync(() => {
          handleApiAsoAuthStartPost(res);
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/auth/respond") {
        await runAsForegroundMutation(() =>
          handleApiAsoAuthRespondPost(req, res)
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/setup/start") {
        runAsForegroundMutationSync(() => {
          handleApiAsoSetupStartPost(res, query);
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/setup/respond") {
        await runAsForegroundMutation(() =>
          handleApiAsoSetupRespondPost(req, res)
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/aso/keywords") {
        await asoRouteHandlers.handleApiAsoKeywordsGet(res, query);
        return;
      }

      if (req.method === "GET" && pathname === "/api/aso/keywords/history") {
        asoRouteHandlers.handleApiAsoKeywordHistoryGet(res, query);
        return;
      }

      if (req.method === "GET" && pathname === "/api/aso/top-apps") {
        await asoRouteHandlers.handleApiAsoTopAppsGet(res, query);
        return;
      }

      if (req.method === "GET" && pathname === "/api/aso/apps/search") {
        await asoRouteHandlers.handleApiAsoAppsSearchGet(res, query);
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/keywords") {
        await runAsForegroundMutation(() =>
          asoRouteHandlers.handleApiAsoKeywordsPost(req, res)
        );
        return;
      }

      if (req.method === "PATCH" && pathname === "/api/aso/keywords/notes") {
        await runAsForegroundMutation(() =>
          asoRouteHandlers.handleApiAsoKeywordsNotesPatch(req, res)
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/keywords/favorite") {
        await runAsForegroundMutation(() =>
          asoRouteHandlers.handleApiAsoKeywordsFavoritePost(req, res)
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/keywords/retry-failed") {
        await runAsForegroundMutation(() =>
          asoRouteHandlers.handleApiAsoKeywordsRetryFailedPost(req, res)
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/aso/keywords/force-refresh") {
        await runAsForegroundMutation(() =>
          asoRouteHandlers.handleApiAsoKeywordsForceRefreshPost(req, res)
        );
        return;
      }

      if (req.method === "DELETE" && pathname === "/api/aso/keywords") {
        await runAsForegroundMutation(() =>
          asoRouteHandlers.handleApiAsoKeywordsDelete(req, res)
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/aso/apps") {
        await asoRouteHandlers.handleApiAsoAppsGet(res, query);
        return;
      }

      if (req.method === "GET" && pathname && !pathname.startsWith("/api/")) {
        const staticPath = resolveStaticPath(DASHBOARD_PUBLIC_DIR, pathname);
        if (staticPath && staticFileExists(staticPath)) {
          sendStaticFile(res, staticPath);
          return;
        }
        sendStaticFile(res, path.join(DASHBOARD_PUBLIC_DIR, "index.html"));
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    } catch (error) {
      reportDashboardError(error, {
        method: req.method,
        path: pathname,
      });
      if (res.writableEnded || res.destroyed) return;
      if (pathname.startsWith("/api/")) {
        const publicError = toUserSafeError(error, "Internal server error.");
        if (publicError.errorCode === "DASHBOARD_DB_BUSY") {
          sendApiError(res, 503, publicError.errorCode, publicError.message);
        } else {
          sendApiError(res, 500, "INTERNAL_ERROR", "Internal server error.");
        }
        return;
      }
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Internal server error.");
    }
  };
}

export function createServer(): http.Server {
  const handle = createServerRequestHandler(prepareDashboardDatabase);
  return http.createServer((req, res) =>
    withDashboardDbWrites(false, () => handle(req, res))
  );
}

export function startDashboard(openBrowser: boolean = true): Promise<never> {
  return new Promise((_, reject) => {
    const server = createServer();
    const dashboardHost = ASO_ENV.dashboardHost;
    const dashboardPort = ASO_ENV.dashboardPort;
    let boundPort = dashboardPort;
    let retriedWithDynamicPort = false;

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" && !retriedWithDynamicPort) {
        retriedWithDynamicPort = true;
        boundPort = 0;
        logger.debug(
          `ASO dashboard port ${dashboardPort} is busy; retrying with an available local port.`
        );
        server.listen(0, dashboardHost);
        return;
      }

      if (err.code === "EADDRINUSE") {
        logger.error(
          `ASO dashboard failed to start: no available local port found after retry (last attempted: ${boundPort}).`
        );
        reject(
          new Error(
            `Failed to start ASO dashboard: no available local port found after retry (last attempted: ${boundPort}).`
          )
        );
        return;
      }
      if (err.code === "EACCES" || err.code === "EPERM") {
        logger.error(
          `ASO dashboard failed to start: cannot bind to ${dashboardHost}:${boundPort} (${err.code}).`
        );
        reject(
          new Error(
            `Cannot bind dashboard to ${dashboardHost}:${boundPort} (${err.code}).`
          )
        );
        return;
      }
      reject(err);
    });

    server.listen(dashboardPort, dashboardHost, () => {
      const address = server.address();
      const activePort =
        address && typeof address === "object" && "port" in address
          ? address.port
          : boundPort;
      const url = formatDashboardHttpUrl(dashboardHost, activePort);
      logger.info(`ASO Dashboard: ${url}`);
      const exposureWarning = getDashboardExposureWarning(
        dashboardHost,
        activePort
      );
      if (exposureWarning) logger.warn(exposureWarning);
      void prepareDashboardDatabase()
        .then(() => {
          if (getConfiguredAsoAdamId()) {
            startConfiguredKeywordRefresh();
          } else {
            dashboardSetupStateManager.start();
          }
        })
        .catch((error) => {
          reportDashboardError(error, { context: "dashboard-database-init" });
          logger.error("Dashboard could not open its database. Check the database and retry.");
        });
      if (openBrowser) {
        const launchUrl = getDashboardBrowserUrl(dashboardHost, activePort);
        try {
          const { exec } = require("child_process");
          const open = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
          exec(`${open} ${launchUrl}`);
        } catch {
          // ignore
        }
      }
    });
  });
}
