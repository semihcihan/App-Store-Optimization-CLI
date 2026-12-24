import * as http from "http";
import * as path from "path";
import { logger } from "../utils/logger";
import { getOwnedAppById } from "../db/owned-apps";
import { useInitializedDatabase } from "../db/store";
import { DATABASE_ACCESS_MESSAGE, databaseAccessGuidance } from "../db/access-error";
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
import { isAsoAuthReauthRequiredError, PopularityAuthRecovery } from "../services/keywords/aso-popularity-service";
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
import { createOwnedAppMetadataHydrator } from "./owned-app-metadata";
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
  enrichKeywords: (country, items, authRecovery) =>
    withDashboardDbWrites(true, () => keywordPipelineService.refreshStartup(country, items, { authRecovery })),
  createAuthRecovery: (observeSignIn, signal) => new PopularityAuthRecovery(
    () => dashboardAuthStateManager.signInWithCredentials(observeSignIn, signal),
    () => {
      const active = dashboardAuthStateManager.activeSignIn();
      return active && observeSignIn(active);
    }
  ),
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
    if (!startupRefreshManager.resumeAfterSetup()) startConfiguredKeywordRefresh();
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
  prompt: AsoInteractivePrompt,
  payload: Record<string, unknown>
): AsoInteractivePromptResponse | null {
  if (payload.kind !== prompt.kind) return null;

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

const ownedAppMetadata = createOwnedAppMetadataHydrator({
  country: DEFAULT_APP_DOCS_HYDRATION_COUNTRY,
  maxAgeMs: ASO_ENV.ownedAppDocRefreshMaxAgeMs,
  onRefreshError: (error, appId) =>
    reportDashboardError(error, { method: "GET", path: "/api/apps/metadata", appId }),
});

const appsHandlers = createAppsHandlers({
  parseJsonBody,
  sendJson,
  sendApiError,
  reportDashboardError,
  hydrateOwnedApp: (app) => ownedAppMetadata.hydrate(app, false),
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

function handleApiAsoRefreshStartPost(res: http.ServerResponse, resumeRunId?: string): void {
  if (resumeRunId !== undefined) {
    sendApiError(res, 409, "REFRESH_CHANGED", "This background refresh is no longer waiting for sign-in.");
    return;
  }
  startStartupRefresh();
  sendJson(res, 202, { success: true, data: getStartupRefreshState() });
}

async function handleApiAsoRefreshStopPost(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const body = await parseJsonBody<{ runId?: unknown }>(req, res);
  if (!body) return;
  if (typeof body.runId !== "string" || !body.runId) {
    sendApiError(res, 400, "INVALID_REQUEST", "A background refresh run ID is required.");
    return;
  }
  if (!startupRefreshManager.stop(body.runId)) {
    sendApiError(res, 409, "REFRESH_CHANGED", "This background refresh has already ended or changed.");
    return;
  }
  sendJson(res, 202, { success: true, data: getStartupRefreshState() });
}

function handleApiDashboardSettingsGet(res: http.ServerResponse): void {
  sendJson(res, 200, { success: true, data: readDashboardSettings() });
}

async function handleApiDashboardSettingsPatch(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const payload = await parseJsonBody<Partial<Record<keyof DashboardSettings, unknown>>>(req, res, {
    invalidShapeMessage: "Settings payload must be an object.",
  });
  if (!payload) return;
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
    sendJson(res, 409, {
      success: false,
      errorCode: "AUTH_IN_PROGRESS",
      error: "Reauthentication is already in progress.",
      operationId: getDashboardAuthState().operationId,
    });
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
    if (state.status === "in_progress") {
      sendJson(res, 409, {
        success: false,
        errorCode: "SETUP_IN_PROGRESS",
        error: "Primary App ID setup is already in progress.",
        operationId: state.operationId,
      });
    } else {
      sendApiError(res, 409, "SETUP_NOT_REQUIRED", "Primary App ID setup is not required.");
    }
    return;
  }

  sendJson(res, 202, { success: true, data: getDashboardSetupState() });
}

function createPromptResponseHandler(
  manager: typeof dashboardAuthStateManager | typeof dashboardSetupStateManager,
  step: "authentication" | "setup"
) {
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const body = await parseJsonBody<Record<string, unknown>>(req, res);
    if (!body) return;
    const { pendingPrompt } = manager.getState();
    if (!pendingPrompt || body.promptId !== pendingPrompt.id) {
      sendApiError(res, 409, "PROMPT_CHANGED", `This ${step} step has changed. Use the current prompt.`);
      return;
    }
    const response = getPendingPromptResponse(pendingPrompt, body);
    if (!response || !manager.submitPromptResponse(pendingPrompt.id, response)) {
      sendApiError(res, 400, "INVALID_PROMPT_RESPONSE", `Prompt response did not match the active ${step} step.`);
      return;
    }
    sendJson(res, 202, { success: true, data: manager.getState() });
  };
}

const asoRouteHandlers = createAsoRouteHandlers({
  parseJsonBody,
  sendJson,
  sendApiError,
  reportDashboardError,
  activeSignIn: dashboardAuthStateManager.activeSignIn,
  signInWithCredentials: dashboardAuthStateManager.signInWithCredentials,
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

async function handleApiAppsGet(_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!getOwnedAppById(DEFAULT_RESEARCH_APP_ID)) {
    await runDashboardDbTask("ensureDefaultResearchAppExists", []);
  }
  const payload = await runDashboardDbTask("sidebarApps", [
    DEFAULT_APP_DOCS_HYDRATION_COUNTRY,
    DEFAULT_ASO_COUNTRY,
  ]);
  payload.sort((a, b) => {
    const ad = a.lastKeywordAddedAt ?? "";
    const bd = b.lastKeywordAddedAt ?? "";
    if (ad && bd && ad !== bd) return bd.localeCompare(ad);
    if (ad && !bd) return -1;
    if (!ad && bd) return 1;
    return a.name.localeCompare(b.name);
  });
  sendJson(res, 200, { success: true, data: payload });
}

type DashboardRoute = {
  handle: (req: http.IncomingMessage, res: http.ServerResponse, query: Record<string, string>) => void | Promise<void>;
  prepareDatabase?: boolean;
  foreground?: boolean;
  errorFallback?: string;
};

const routes: Partial<Record<string, DashboardRoute>> = {
  "GET /": {
    handle: (_req, res) => sendStaticFile(res, path.join(DASHBOARD_PUBLIC_DIR, "index.html")),
  },
  "GET /health": {
    handle: (_req, res) => sendJson(res, 200, { success: true }),
  },
  "GET /api/dashboard/version": {
    handle: async (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 200, { success: true, data: await getPackageUpdateStatus() });
    },
  },
  [`GET ${DASHBOARD_RUNTIME_CONFIG_PATH}`]: {
    handle: (_req, res) => sendDashboardRuntimeConfig(res, process.env.NODE_ENV ?? "", process.env.BUGSNAG_API_KEY),
  },

  "GET /api/apps": { handle: handleApiAppsGet, prepareDatabase: true },
  "GET /api/apps/metadata": {
    prepareDatabase: true,
    handle: async (_req, res) => {
      const data = await ownedAppMetadata.refreshSidebar();
      if (!res.destroyed) sendJson(res, 200, { success: true, data });
    },
  },
  "POST /api/apps": { handle: appsHandlers.handleApiAppsPost, prepareDatabase: true, foreground: true },
  "DELETE /api/apps": { handle: appsHandlers.handleApiAppsDelete, prepareDatabase: true, foreground: true },

  "GET /api/aso/auth/status": { handle: (_req, res) => handleApiAsoAuthStatusGet(res) },
  "POST /api/aso/auth/start": {
    handle: (_req, res) => handleApiAsoAuthStartPost(res), prepareDatabase: true, foreground: true,
  },
  "POST /api/aso/auth/respond": {
    handle: createPromptResponseHandler(dashboardAuthStateManager, "authentication"), prepareDatabase: true, foreground: true,
  },
  "GET /api/aso/setup/status": {
    handle: (_req, res) => handleApiAsoSetupStatusGet(res), prepareDatabase: true,
  },
  "POST /api/aso/setup/start": {
    handle: (_req, res, query) => handleApiAsoSetupStartPost(res, query), prepareDatabase: true, foreground: true,
  },
  "POST /api/aso/setup/respond": {
    handle: createPromptResponseHandler(dashboardSetupStateManager, "setup"), prepareDatabase: true, foreground: true,
  },

  "GET /api/aso/refresh-status": { handle: (_req, res) => handleApiAsoRefreshStatusGet(res) },
  "POST /api/aso/refresh/start": {
    handle: (_req, res, query) => handleApiAsoRefreshStartPost(res, query.resumeRunId), foreground: true,
  },
  "POST /api/aso/refresh/stop": { handle: handleApiAsoRefreshStopPost, foreground: true },
  "GET /api/dashboard/settings": { handle: (_req, res) => handleApiDashboardSettingsGet(res) },
  "PATCH /api/dashboard/settings": { handle: handleApiDashboardSettingsPatch, foreground: true },

  "GET /api/aso/keywords": { handle: (_req, res, query) => asoRouteHandlers.handleApiAsoKeywordsGet(res, query) },
  "POST /api/aso/keywords": {
    handle: asoRouteHandlers.handleApiAsoKeywordsPost,
    prepareDatabase: true,
    foreground: true,
    errorFallback: "Failed to add keywords",
  },
  "DELETE /api/aso/keywords": {
    handle: asoRouteHandlers.handleApiAsoKeywordsDelete,
    prepareDatabase: true,
    foreground: true,
    errorFallback: "Failed to delete keywords",
  },
  "PATCH /api/aso/keywords/notes": {
    handle: asoRouteHandlers.handleApiAsoKeywordsNotesPatch, prepareDatabase: true, foreground: true,
  },
  "POST /api/aso/keywords/favorite": {
    handle: asoRouteHandlers.handleApiAsoKeywordsFavoritePost,
    prepareDatabase: true,
    foreground: true,
    errorFallback: "Failed to update keyword favorite status",
  },
  "POST /api/aso/keywords/retry-failed": {
    handle: asoRouteHandlers.handleApiAsoKeywordsRetryFailedPost,
    prepareDatabase: true,
    foreground: true,
    errorFallback: "Failed to retry failed keywords",
  },
  "POST /api/aso/keywords/force-refresh": {
    handle: asoRouteHandlers.handleApiAsoKeywordsForceRefreshPost,
    prepareDatabase: true,
    foreground: true,
    errorFallback: "Failed to force refresh keywords",
  },
  "GET /api/aso/keywords/history": {
    handle: (_req, res, query) => asoRouteHandlers.handleApiAsoKeywordHistoryGet(res, query), prepareDatabase: true,
  },
  "GET /api/aso/top-apps": {
    handle: (_req, res, query) => asoRouteHandlers.handleApiAsoTopAppsGet(res, query), prepareDatabase: true,
  },
  "GET /api/aso/apps/search": {
    handle: (_req, res, query) => asoRouteHandlers.handleApiAsoAppsSearchGet(res, query), prepareDatabase: true,
  },
  "GET /api/aso/apps": {
    handle: (_req, res, query) => asoRouteHandlers.handleApiAsoAppsGet(res, query), prepareDatabase: true,
  },
};

const structuredDispatchErrors = new Set<DashboardErrorCode>([
  "DASHBOARD_DB_BUSY", "APP_CHANGED", "KEYWORD_CHANGED", "KEYWORD_BUSY", "NOT_FOUND",
]);

// These failures skip Bugsnag and the UI shows a generic message, so the terminal
// is the only place the user sees the path. Polling would repeat it, so log once.
let loggedDatabaseAccessGuidance = false;
function logDatabaseAccessGuidanceOnce(guidance: string): void {
  if (loggedDatabaseAccessGuidance) return;
  loggedDatabaseAccessGuidance = true;
  logger.error(guidance);
}

export function createServerRequestHandler(
  prepareDatabase?: () => Promise<void>
): http.RequestListener {
  return async (req, res) => {
    const url = req.url ?? "/";
    const [pathname] = url.split("?", 1);
    const route = routes[`${req.method} ${pathname}`];
    let errorFallback: string | undefined;
    try {
      if (route) {
        if (route.prepareDatabase) await prepareDatabase?.();
        errorFallback = route.errorFallback;
        if (route.foreground) foregroundMutationCount += 1;
        try {
          const pending = route.handle(req, res, parseQuery(url));
          if (pending) await pending;
        } finally {
          if (route.foreground) foregroundMutationCount -= 1;
        }
        return;
      }

      if (req.method === "GET" && pathname && !pathname.startsWith("/api/")) {
        const staticPath = resolveStaticPath(DASHBOARD_PUBLIC_DIR, pathname);
        sendStaticFile(res, staticPath && staticFileExists(staticPath)
          ? staticPath
          : path.join(DASHBOARD_PUBLIC_DIR, "index.html"));
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    } catch (error) {
      const denied = route?.prepareDatabase && databaseAccessGuidance(error);
      if (denied) logDatabaseAccessGuidanceOnce(denied);
      else reportDashboardError(error, { method: req.method, path: pathname });
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      if (denied) {
        sendApiError(res, 500, "INTERNAL_ERROR", DATABASE_ACCESS_MESSAGE);
        return;
      }
      if (pathname.startsWith("/api/")) {
        const publicError = toUserSafeError(error, errorFallback ?? "Internal server error.");
        if (errorFallback || structuredDispatchErrors.has(publicError.errorCode)) {
          sendApiError(res, statusForDashboardErrorCode(publicError.errorCode), publicError.errorCode, publicError.message);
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
          const guidance = databaseAccessGuidance(error);
          if (guidance) {
            logDatabaseAccessGuidanceOnce(guidance);
            return;
          }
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
