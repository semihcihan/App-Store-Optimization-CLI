import { PassThrough } from "stream";
import { join } from "node:path";
import { jest } from "@jest/globals";
import {
  createOwnedAppIfMissing,
  deleteOwnedAppById,
  getOwnedAppById,
  listOwnedApps,
  upsertOwnedApps,
  updateOwnedAppSnapshots,
} from "../db/owned-apps";
import {
  deleteAppKeywords,
  deleteAppKeywordsByAppId,
  getAppLastKeywordAddedAtMap,
  setAppKeywordFavorite,
  setAppKeywordNotes,
} from "../db/app-keywords";
import { listAppKeywordPositionHistory } from "../db/app-keyword-position-history";
import { getKeyword } from "../db/aso-keywords";
import {
  getKeywordFailures,
} from "../db/aso-keyword-failures";
import {
  getCompetitorAppDocs,
  upsertCompetitorAppDocs,
} from "../db/aso-apps";
import {
  getAsoAppDocsLocal,
  refreshAsoKeywordOrderLocal,
} from "../services/keywords/aso-local-cache-service";
import { getDb } from "../db/store";
import { ASO_ENV } from "../shared/aso-env";
import { asoAuthService } from "../services/auth/aso-auth-service";
import {
  getConfiguredAsoAdamId,
  resetAsoAdamIdRuntimeOverrideForTests,
  saveAsoAdamId,
} from "../services/keywords/aso-adam-id-service";
import { keywordPipelineService } from "../services/keywords/keyword-pipeline-service";
import { asoPopularityService, isAsoAuthReauthRequiredError } from "../services/keywords/aso-popularity-service";
import { requestPopularitiesWithKwsRetry } from "../services/keywords/aso-apple-popularity-client";
import { reportBugsnagError } from "../services/telemetry/error-reporter";
import { fetchOwnedAppSnapshotsFromApi } from "./owned-app-details";
import { createServerRequestHandler } from "./server";
import * as staticFiles from "./static-files";
import { getPackageUpdateStatus } from "../services/runtime/version-check-service";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import { logger } from "../utils/logger";
import { readKeywordTargets, type KeywordTargets } from "./keyword-targets";
import { fetchSensorTowerMetricsForApps } from "../services/sensortower/sensortower-app-service";
import {
  getSensorTowerAppMetrics,
  upsertSensorTowerAppMetrics,
} from "../db/sensor-tower-app-metrics";

let mockAsoConfig: Record<string, unknown> = {};
const mockDiscoverRefresh = jest.fn(async (..._args: unknown[]) => ({ id: "fixture", count: 0 }));
const mockReleaseRefresh = jest.fn();
const mockReadRefreshBatch = jest.fn(async () => [{ keyword: "refresh term", popularity: 10 }]);


jest.mock("./dashboard-db", () => ({
  withDashboardDbWrites: (_background: boolean, operation: () => unknown) => operation(),
  runDashboardDbTask: async (name: string, args: unknown[], { app, keywords }: { app?: unknown; keywords?: unknown } = {}) => {
    if (name === "refreshCandidates") return mockDiscoverRefresh(...args);
    if (name === "releaseRefreshCandidates") return mockReleaseRefresh(...args);
    if (name === "refreshCandidateBatch") return mockReadRefreshBatch();
    return jest.requireActual<{
      executeDashboardDbTask: (name: string, args: unknown[], app?: unknown, keywords?: unknown) => unknown;
    }>("./dashboard-db-tasks").executeDashboardDbTask(name, args, app, keywords);
  },
}));

jest.mock("./keyword-targets", () => ({
  ...jest.requireActual<object>("./keyword-targets"),
  readKeywordTargets: jest.fn(),
  readFailedKeywordTargets: jest.fn(() => []),
  matchingKeywordTargets: (_appId: string, scope: KeywordTargets) => scope.targets,
  commitKeywordRemoval: (appId: string, country: string, keywords: string[]) => ({
    removedCount: jest.requireMock<typeof import("../db/app-keywords")>("../db/app-keywords")
      .deleteAppKeywords(appId, keywords, country),
    acceptedKeywords: keywords,
  }),
}));

jest.mock("../services/runtime/version-check-service", () => ({
  getPackageUpdateStatus: jest.fn(),
}));

jest.mock("../db/owned-apps", () => ({
  createOwnedAppIfMissing: jest.fn(),
  deleteOwnedAppById: jest.fn(() => 0),
  getOwnedAppById: jest.fn(() => null),
  listOwnedApps: jest.fn(() => []),
  upsertOwnedApps: jest.fn(),
  updateOwnedAppSnapshots: jest.fn(),
}));

jest.mock("../db/app-keywords", () => ({
  listByApp: jest.fn(() => []),
  createAppKeywords: jest.fn(),
  deleteAppKeywords: jest.fn(() => 0),
  deleteAppKeywordsByAppId: jest.fn(() => 0),
  getAppLastKeywordAddedAtMap: jest.fn(() => new Map()),
  setAppKeywordFavorite: jest.fn(() => true),
  setAppKeywordNotes: jest.fn(() => true),
}));

jest.mock("../db/app-keyword-position-history", () => ({
  listAppKeywordPositionHistory: jest.fn(() => []),
}));

jest.mock("../db/aso-keywords", () => ({
  getKeyword: jest.fn(() => null),
  upsertKeywords: jest.fn(),
}));

jest.mock("../db/aso-apps", () => ({
  getCompetitorAppDocs: jest.fn(() => []),
  upsertCompetitorAppDocs: jest.fn(),
}));

jest.mock("../db/sensor-tower-app-metrics", () => ({
  getSensorTowerAppMetrics: jest.fn(() => []),
  upsertSensorTowerAppMetrics: jest.fn(),
}));

jest.mock("../db/aso-keyword-failures", () => ({
  listKeywordFailuresForApp: jest.fn(() => []),
  getKeywordFailures: jest.fn(() => []),
  deleteKeywordFailures: jest.fn(() => 0),
  upsertKeywordFailures: jest.fn(),
}));

jest.mock("../services/keywords/keyword-pipeline-service", () => ({
  keywordPipelineService: {
    normalizeKeywords: jest.fn((input: string[]) =>
      Array.from(new Set(input.map((item) => item.trim().toLowerCase()).filter(Boolean)))
    ),
    runPopularityStage: jest.fn(async () => ({
      hits: [],
      pendingItems: [],
      orderRefreshKeywords: [],
      failedKeywords: [],
    })),
    enrichAndPersist: jest.fn(async () => ({
      items: [],
      failedKeywords: [],
    })),
    persistBackgroundEnrichmentCrashFailures: jest.fn(),
    refreshOrder: jest.fn(async () => []),
    retryKeywordMetrics: jest.fn(async (_country: string, keywords: string[]) => ({
      retriedKeywords: new Set(keywords),
    })),
    forceRefresh: jest.fn(async () => ({
      items: [],
      failedKeywords: [],
      filteredOut: [],
    })),
    refreshStartup: jest.fn(async () => ({ items: [], failedKeywords: [] })),
  },
}));

jest.mock("../services/auth/aso-auth-service", () => ({
  asoAuthService: {
    reAuthenticate: jest.fn(async () => {}),
    getCookieHeader: jest.fn(async () => "api=fixture"),
    refreshSavedAppAdsSession: jest.fn(async () => null),
  },
}));

jest.mock("../services/keywords/aso-apple-popularity-client", () => ({
  getPopularityRetryCooldown: jest.fn(),
  requestPopularitiesWithKwsRetry: jest.fn(),
}));

jest.mock("../services/keywords/aso-popularity-service", () => ({
  ...jest.requireActual<typeof import("../services/keywords/aso-popularity-service")>("../services/keywords/aso-popularity-service"),
  isAsoAuthReauthRequiredError: jest.fn(() => false),
}));

jest.mock("../services/telemetry/error-reporter", () => ({
  reportBugsnagError: jest.fn(),
}));

jest.mock("../services/runtime/aso-config-service", () => ({
  readAsoConfig: jest.fn(() => ({ ...mockAsoConfig })),
  writeAsoConfig: jest.fn((config: Record<string, unknown>) => {
    mockAsoConfig = { ...config };
  }),
}));

jest.mock("../services/keywords/aso-local-cache-service", () => ({
  getAsoAppDocsLocal: jest.fn(async () => []),
  refreshAsoKeywordOrderLocal: jest.fn(async () => ({
    keyword: "",
    normalizedKeyword: "",
    appCount: 0,
    orderedAppIds: [],
  })),
}));

jest.mock("../db/store", () => ({
  getDb: jest.fn(() => ({
    prepare: jest.fn(() => ({
      get: jest.fn(() => undefined),
      all: jest.fn(() => []),
    })),
  })),
}));

jest.mock("./owned-app-details", () => ({
  fetchOwnedAppSnapshotsFromApi: jest.fn(async () => []),
}));

jest.mock("../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../services/sensortower/sensortower-app-service", () => ({
  fetchSensorTowerMetricsForApps: jest.fn(async () => new Map()),
}));

const mockFetchSensorTowerMetricsForApps = jest.mocked(fetchSensorTowerMetricsForApps);

async function request(params: {
  method: string;
  path: string;
  body?: unknown;
  rawBody?: string;
  prepareDatabase?: () => Promise<void>;
}): Promise<{
  statusCode: number;
  json: any | null;
  text: string;
}> {
  const handler = createServerRequestHandler(params.prepareDatabase);
  const payload = params.rawBody ?? (params.body === undefined ? "" : JSON.stringify(params.body));

  return new Promise((resolve) => {
    const req = new PassThrough() as any;
    req.method = params.method;
    req.url = params.path;
    req.headers = {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    };

    const res = new PassThrough() as any;
    let statusCode = 200;
    const chunks: Buffer[] = [];
    res.statusCode = statusCode;
    res.headers = {};
    res.setHeader = (name: string, value: unknown) => {
      res.headers[name.toLowerCase()] = value;
    };
    res.writeHead = (code: number, headers?: Record<string, unknown>) => {
      statusCode = code;
      res.statusCode = code;
      if (headers) {
        for (const [key, value] of Object.entries(headers)) {
          res.headers[key.toLowerCase()] = value;
        }
      }
      return res;
    };

    res.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    res.on("finish", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let json: any | null = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      resolve({ statusCode, json, text });
    });

    handler(req, res);

    if (payload) req.write(payload);
    req.end();
  });
}

function createPagedKeywordDbMock(params: {
  summary: { total_count: number; failed_count: number; pending_count: number };
  filteredCount: number;
  rows: Array<{ normalized_keyword: string } & Record<string, unknown>>;
  associations?: unknown[];
}) {
  const getResponses: unknown[] = [
    params.summary,
    { total_count: params.filteredCount },
  ];
  const allResponses: unknown[][] = [
    params.rows.map(({ normalized_keyword }) => ({ normalized_keyword })),
    params.rows,
    params.associations ?? [],
  ];
  return {
    transaction: (operation: () => unknown) => operation,
    prepare: jest.fn((_: string) => ({
      get: jest.fn(() => getResponses.shift()),
      all: jest.fn(() => allResponses.shift() ?? []),
    })),
  };
}

describe("dashboard server routes", () => {
  const mockLogger = jest.mocked(logger);
  const mockGetDb = jest.mocked(getDb);
  const mockGetOwnedAppById = jest.mocked(getOwnedAppById);
  const mockDeleteOwnedAppById = jest.mocked(deleteOwnedAppById);
  const mockListOwnedApps = jest.mocked(listOwnedApps);
  const mockUpsertOwnedApps = jest.mocked(upsertOwnedApps);
  const mockUpdateOwnedAppSnapshots = jest.mocked(updateOwnedAppSnapshots);
  const mockGetAppLastKeywordAddedAtMap = jest.mocked(getAppLastKeywordAddedAtMap);
  const mockListAppKeywordPositionHistory = jest.mocked(
    listAppKeywordPositionHistory
  );
  const mockGetKeywordFailures = jest.mocked(getKeywordFailures);
  const mockDeleteAppKeywords = jest.mocked(deleteAppKeywords);
  const mockDeleteAppKeywordsByAppId = jest.mocked(deleteAppKeywordsByAppId);
  const mockSetAppKeywordFavorite = jest.mocked(setAppKeywordFavorite);
  const mockGetKeyword = jest.mocked(getKeyword);
  const mockGetCompetitorAppDocs = jest.mocked(getCompetitorAppDocs);
  const mockUpsertCompetitorAppDocs = jest.mocked(upsertCompetitorAppDocs);
  const mockGetSensorTowerAppMetrics = jest.mocked(getSensorTowerAppMetrics);
  const mockUpsertSensorTowerAppMetrics = jest.mocked(
    upsertSensorTowerAppMetrics
  );
  const mockFetchOwnedAppSnapshotsFromApi = jest.mocked(fetchOwnedAppSnapshotsFromApi);
  const mockGetAsoAppDocsLocal = jest.mocked(getAsoAppDocsLocal);
  const mockRefreshAsoKeywordOrderLocal = jest.mocked(refreshAsoKeywordOrderLocal);
  const mockReAuthenticate = jest.mocked(asoAuthService.reAuthenticate);
  const mockFetchKeywordStage = jest.mocked(
    keywordPipelineService.runPopularityStage
  );
  const mockRefreshOrder = jest.mocked(keywordPipelineService.refreshOrder);
  const mockRetryFailed = jest.mocked(keywordPipelineService.retryKeywordMetrics);
  const mockForceRefresh = jest.mocked(keywordPipelineService.forceRefresh);
  const mockIsAsoAuthReauthRequiredError = jest.mocked(isAsoAuthReauthRequiredError);

  beforeEach(() => {
    jest.clearAllMocks();
    mockAsoConfig = {};
    mockGetDb.mockReturnValue({
      transaction: (operation: () => unknown) => Object.assign(operation, { immediate: operation }),
      prepare: jest.fn(() => ({
        get: jest.fn(() => undefined),
        all: jest.fn(() => []),
        run: jest.fn(),
      })),
    } as any);
    mockGetOwnedAppById.mockImplementation((id) => ({ id, instanceId: "current", name: id }) as any);
    jest.mocked(readKeywordTargets).mockImplementation((_appId, _country, keywords) =>
      keywords.map((keyword) => ({ keyword, associationId: "fixture", removalId: null }))
    );
    mockDeleteOwnedAppById.mockReturnValue(0);
    mockListOwnedApps.mockReturnValue([]);
    mockGetAppLastKeywordAddedAtMap.mockReturnValue(new Map());
    mockGetKeywordFailures.mockReturnValue([]);
    mockDeleteAppKeywords.mockReturnValue(0);
    mockDeleteAppKeywordsByAppId.mockReturnValue(0);
    mockSetAppKeywordFavorite.mockReturnValue(true);
    mockListAppKeywordPositionHistory.mockReturnValue([]);
    mockGetKeyword.mockReturnValue(null);
    mockGetCompetitorAppDocs.mockReturnValue([]);
    mockGetSensorTowerAppMetrics.mockReturnValue([]);
    mockFetchSensorTowerMetricsForApps.mockResolvedValue(new Map());
    mockFetchOwnedAppSnapshotsFromApi.mockResolvedValue([]);
    mockUpdateOwnedAppSnapshots.mockReturnValue([]);
    mockGetAsoAppDocsLocal.mockResolvedValue([]);
    mockRefreshAsoKeywordOrderLocal.mockResolvedValue({
      keyword: "",
      normalizedKeyword: "",
      appCount: 0,
      orderedAppIds: [],
    });
    mockReAuthenticate.mockResolvedValue("ok");
    mockFetchKeywordStage.mockResolvedValue({
      hits: [],
      pendingItems: [],
      orderRefreshKeywords: [],
      failedKeywords: [],
      filteredOut: [],
    });
    mockRefreshOrder.mockResolvedValue([]);
    mockRetryFailed.mockImplementation(async (_country, keywords) => ({
      retriedKeywords: new Set(keywords),
    }));
    mockForceRefresh.mockResolvedValue({
      items: [],
      failedKeywords: [],
      filteredOut: [],
    });
    mockIsAsoAuthReauthRequiredError.mockReturnValue(false);
  });

  it("returns health status", async () => {
    const response = await request({ method: "GET", path: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json).toEqual({ success: true });
  });

  it("keeps database permission failures local and logs the guidance once when dashboard requests retry startup", async () => {
    const failure = Object.assign(new Error("permission denied"), { code: "EACCES", path: ASO_ENV.dbPath });
    const prepareDatabase = async () => { throw failure; };
    for (const path of ["/api/apps", "/api/aso/keywords/history", "/api/apps"]) {
      const response = await request({ method: "GET", path, prepareDatabase });
      expect(response.statusCode).toBe(500);
      expect(response.json.error).toContain("write access");
      expect(response.text).not.toContain(ASO_ENV.dbPath);
    }
    expect(reportBugsnagError).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(`Cannot write to "${ASO_ENV.dbPath}"`));
  });

  it("dispatches health, status, and unknown routes while database preparation is pending", async () => {
    let finishPreparation!: () => void;
    const pendingPreparation = new Promise<void>((resolve) => { finishPreparation = resolve; });
    const prepareDatabase = jest.fn(() => pendingPreparation);
    const apps = request({ method: "GET", path: "/api/apps", prepareDatabase });
    try {
      const responses = await Promise.all([
        request({ method: "GET", path: "/health", prepareDatabase }),
        request({ method: "GET", path: "/api/aso/auth/status", prepareDatabase }),
        request({ method: "GET", path: "/api/aso/refresh-status", prepareDatabase }),
        request({ method: "GET", path: "/api/aso/unknown", prepareDatabase }),
        request({ method: "PUT", path: "/api/apps", prepareDatabase }),
      ]);
      expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200, 200, 404, 404]);
      expect(prepareDatabase).toHaveBeenCalledTimes(1);
      expect(mockListOwnedApps).not.toHaveBeenCalled();
    } finally {
      finishPreparation();
      await apps;
    }
    expect((await apps).json).toEqual({ success: true, data: [] });
  });

  it("serves matching static assets and falls back to the dashboard document", async () => {
    const prepareDatabase = jest.fn(async () => {});
    const assetPath = join("assets", "dashboard.css");
    const exists = jest.spyOn(staticFiles, "staticFileExists")
      .mockImplementation((filePath) => filePath.endsWith(assetPath));
    const send = jest.spyOn(staticFiles, "sendStaticFile").mockImplementation((res, filePath) => {
      res.writeHead(200);
      res.end(filePath);
    });
    try {
      const asset = await request({ method: "GET", path: "/assets/dashboard.css?v=1", prepareDatabase });
      const document = await request({ method: "GET", path: "/keywords/selected", prepareDatabase });
      expect(asset.statusCode).toBe(200);
      expect(asset.text.endsWith(assetPath)).toBe(true);
      expect(document.statusCode).toBe(200);
      expect(document.text).toMatch(/index\.html$/);
      expect(prepareDatabase).not.toHaveBeenCalled();
    } finally {
      exists.mockRestore();
      send.mockRestore();
    }
  });

  it("exposes shared package update status through the dashboard API", async () => {
    const status = {
      currentVersion: "0.19.0",
      latestVersion: "0.20.0",
      updateAvailable: true,
      updateCommand: "npm install -g aso-cli@latest",
    };
    jest.mocked(getPackageUpdateStatus).mockResolvedValue(status);
    const response = await request({ method: "GET", path: "/api/dashboard/version" });
    expect(response.statusCode).toBe(200);
    expect(response.json).toEqual({ success: true, data: status });
  });

  it("returns runtime config payload", async () => {
    const response = await request({
      method: "GET",
      path: "/runtime-config.js",
    });

    expect(response.statusCode).toBe(200);
    expect(response.text).toContain("window.__ASO_DASHBOARD_RUNTIME__");
  });

  it("returns startup refresh status", async () => {
    const response = await request({
      method: "GET",
      path: "/api/aso/refresh-status",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.success).toBe(true);
    expect(response.json?.data).toEqual(
      expect.objectContaining({
        status: expect.any(String),
      })
    );
  });

  it("serves the cached page and accepts stop while manual refresh discovers candidates", async () => {
    mockAsoConfig.dashboardSettings = {
      refreshMode: "manual",
      includeResearchAppsInKeywordRefresh: false,
    };
    mockGetDb.mockReturnValue(createPagedKeywordDbMock({
      summary: { total_count: 1, failed_count: 0, pending_count: 0 },
      filteredCount: 1,
      rows: [{ keyword: "cached", normalized_keyword: "cached", ordered_app_ids: "[]" }],
    }) as any);

    let finishDiscovery!: (selection: { id: string; count: number }) => void;
    mockDiscoverRefresh.mockImplementationOnce(() => new Promise((resolve) => {
      finishDiscovery = resolve;
    }));

    try {
      const start = await request({ method: "POST", path: "/api/aso/refresh/start" });
      expect(start.statusCode).toBe(202);
      expect(start.json?.data.status).toBe("running");
      expect(mockDiscoverRefresh).toHaveBeenCalledWith("US", false, expect.any(Number));

      const cached = await request({
        method: "GET",
        path: "/api/aso/keywords?country=US&appId=research",
      });
      expect(cached.statusCode).toBe(200);
      expect(cached.json?.data.items).toEqual([expect.objectContaining({ keyword: "cached" })]);

      const stop = await request({ method: "POST", path: "/api/aso/refresh/stop", body: { runId: start.json?.data.runId } });
      expect(stop.statusCode).toBe(202);
      expect(stop.json?.data.stopRequested).toBe(true);
    } finally {
      finishDiscovery({ id: "pending-discovery", count: 1 });
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    const stopped = await request({ method: "GET", path: "/api/aso/refresh-status" });
    expect(stopped.json?.data.status).toBe("stopped");
    expect(mockReleaseRefresh).toHaveBeenCalledWith("pending-discovery");
    expect(keywordPipelineService.refreshStartup).not.toHaveBeenCalled();
  });

  describe("refresh authentication and app access", () => {
    const sdk = jest.mocked(requestPopularitiesWithKwsRetry);
    const refresh = jest.mocked(keywordPipelineService.refreshStartup);
    const post = (path: string, body?: Record<string, unknown>) => request({ method: "POST", path, body });
    const refreshStatus = () => request({ method: "GET", path: "/api/aso/refresh-status" });
    const authStatus = () => request({ method: "GET", path: "/api/aso/auth/status" });
    const signInRequired = { statusCode: 401, data: {}, attempts: 1 };
    const success = { statusCode: 200, data: { status: "success", data: [{ name: "refresh term", popularity: 25 }] }, attempts: 1 };
    async function waitForRefresh(predicate: (state: any) => boolean) {
      for (let attempt = 0; attempt < 60; attempt++) {
        const { json } = await refreshStatus();
        if (predicate(json.data)) return json.data;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Refresh did not reach the expected state");
    }

    beforeEach(() => {
      saveAsoAdamId("1111111111");
      mockDiscoverRefresh.mockResolvedValue({ id: "fixture", count: 1 });
      sdk.mockReset();
      refresh.mockImplementation(async (country, items, options) => {
        const result = await asoPopularityService.fetchKeywordPopularitiesWithFailures(items.map(({ keyword }) => keyword), options);
        return { items: Object.keys(result.popularities).map((keyword) => ({ keyword } as any)), failedKeywords: result.failedKeywords };
      });
      jest.mocked(isAsoAuthReauthRequiredError).mockImplementation(
        jest.requireActual<typeof import("../services/keywords/aso-popularity-service")>("../services/keywords/aso-popularity-service").isAsoAuthReauthRequiredError
      );
    });

    afterEach(() => {
      resetAsoAdamIdRuntimeOverrideForTests();
      mockDiscoverRefresh.mockResolvedValue({ id: "fixture", count: 0 });
      refresh.mockResolvedValue({ items: [], failedKeywords: [] });
    });

    it("completes a manual refresh without browser participation", async () => {
      sdk.mockResolvedValueOnce(signInRequired).mockResolvedValue(success);
      mockReAuthenticate.mockResolvedValueOnce("signed in");
      const started = await post("/api/aso/refresh/start");
      const finished = await waitForRefresh((state) => state.status === "completed");
      expect(finished.runId).toBe(started.json.data.runId);
      expect(finished.counters.refreshedKeywordCount).toBe(1);
      expect(mockReAuthenticate).toHaveBeenCalledTimes(1);
      expect(sdk).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])("settles a prompted refresh once (stop=%s), with a fresh allowance on explicit start", async (stop) => {
      sdk.mockResolvedValue(signInRequired);
      mockReAuthenticate.mockImplementationOnce(async (options) => {
        await options?.promptHandler?.prompt({ kind: "verification_code", title: "Verification", message: "Enter code", digits: 6 });
        return "signed in";
      });
      const started = await post("/api/aso/refresh/start");
      const runId = started.json.data.runId;
      const waiting = await waitForRefresh((state) => Boolean(state.authOperationId));
      expect(waiting).toMatchObject({ runId, status: "running" });
      const auth = (await authStatus()).json.data;
      expect(waiting.authOperationId).toBe(auth.operationId);
      if (stop) {
        expect((await post("/api/aso/refresh/stop", { runId })).statusCode).toBe(202);
        await waitForRefresh((state) => state.status === "stopped");
      }
      expect((await post("/api/aso/auth/respond", { promptId: auth.pendingPrompt.id, kind: "verification_code", code: "123456" })).statusCode).toBe(202);
      const terminal = await waitForRefresh((state) => state.status === (stop ? "stopped" : "failed"));
      expect(terminal.runId).toBe(runId);
      expect(terminal.requiresReauthentication).toBe(!stop);
      expect(sdk).toHaveBeenCalledTimes(stop ? 1 : 2);
      expect((await post(`/api/aso/refresh/start?resumeRunId=${runId}`)).json.errorCode).toBe("REFRESH_CHANGED");

      sdk.mockResolvedValueOnce(signInRequired).mockResolvedValue(success);
      const next = await post("/api/aso/refresh/start");
      expect(next.json.data.runId).not.toBe(runId);
      await waitForRefresh((state) => state.status === "completed");
      expect(mockReAuthenticate).toHaveBeenCalledTimes(2);
    });

    it.each(["manual", "startup"])("resumes a %s refresh exactly once after correcting app access", async (refreshMode) => {
      mockAsoConfig.dashboardSettings = { refreshMode };
      sdk.mockImplementation(async (_terms, _cookie, adamId) => adamId === "2222222222" ? success : ({
        statusCode: 403, attempts: 1, data: { error: { errors: [{ messageCode: "NO_USER_OWNED_APPS_FOUND_CODE" }] } },
      }));
      const saveIdFromPrompt = async (adamId: string) => {
        const setup = await post("/api/aso/setup/start?force=1");
        expect(setup.statusCode).toBe(202);
        const { pendingPrompt } = setup.json.data;
        const save = await post("/api/aso/setup/respond", { kind: "primary_app_id", promptId: pendingPrompt.id, adamId });
        expect(save.statusCode).toBe(202);
      };
      if (refreshMode === "startup") await saveIdFromPrompt("1111111111");
      else await post("/api/aso/refresh/start");
      const failed = await waitForRefresh((state) => state.status === "failed");
      expect(failed).toMatchObject({ errorCode: "PRIMARY_APP_ID_RECONFIGURE_REQUIRED", requiresReauthentication: false });

      await saveIdFromPrompt("2222222222");
      const completed = await waitForRefresh((state) => state.status === "completed");
      expect(completed.runId).not.toBe(failed.runId);
      expect(completed.counters.refreshedKeywordCount).toBe(1);
      expect(mockReAuthenticate).not.toHaveBeenCalled();
      expect(mockDiscoverRefresh).toHaveBeenCalledTimes(2);
      expect(sdk.mock.calls.map((call) => call[2])).toEqual(["1111111111", "2222222222"]);
    });
  });

  it("rejects a stop and an auth resume for a previous refresh run", async () => {
    const first = await request({ method: "POST", path: "/api/aso/refresh/start" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    let finishDiscovery!: (selection: { id: string; count: number }) => void;
    mockDiscoverRefresh.mockImplementationOnce(() => new Promise((resolve) => {
      finishDiscovery = resolve;
    }));
    const next = await request({ method: "POST", path: "/api/aso/refresh/start" });
    try {
      const runId = first.json.data.runId;
      expect(next.json.data.runId).not.toBe(runId);
      const stop = await request({ method: "POST", path: "/api/aso/refresh/stop", body: { runId } });
      expect(stop.statusCode).toBe(409);
      expect(stop.json.errorCode).toBe("REFRESH_CHANGED");
      const resume = await request({ method: "POST", path: `/api/aso/refresh/start?resumeRunId=${runId}` });
      expect(resume.statusCode).toBe(409);
      const current = await request({ method: "GET", path: "/api/aso/refresh-status" });
      expect(current.json.data).toMatchObject({ runId: next.json.data.runId, stopRequested: false });
    } finally {
      finishDiscovery({ id: "another-run", count: 0 });
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  });

  it("returns default dashboard settings", async () => {
    const response = await request({
      method: "GET",
      path: "/api/dashboard/settings",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.success).toBe(true);
    expect(response.json?.data).toEqual({
      includeResearchAppsInKeywordRefresh: true,
      refreshMode: "startup",
    });
  });

  it("updates dashboard settings", async () => {
    const response = await request({
      method: "PATCH",
      path: "/api/dashboard/settings",
      body: {
        includeResearchAppsInKeywordRefresh: false,
        refreshMode: "manual",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.success).toBe(true);
    expect(response.json?.data).toEqual({
      includeResearchAppsInKeywordRefresh: false,
      refreshMode: "manual",
    });
    expect(mockAsoConfig).toEqual({
      dashboardSettings: {
        includeResearchAppsInKeywordRefresh: false,
        refreshMode: "manual",
      },
    });
  });

  it("returns apps sorted and ensures default research app", async () => {
    mockGetOwnedAppById.mockReturnValue(null);
    mockListOwnedApps.mockReturnValue([
      { id: "2", kind: "owned", name: "Beta", lastFetchedAt: null } as any,
      { id: "1", kind: "owned", name: "Alpha", lastFetchedAt: null } as any,
    ]);
    mockGetAppLastKeywordAddedAtMap.mockReturnValue(
      new Map([
        ["2", "2026-03-10T00:00:00.000Z"],
        ["1", "2026-03-09T00:00:00.000Z"],
      ])
    );

    const response = await request({ method: "GET", path: "/api/apps" });

    expect(response.statusCode).toBe(200);
    expect(mockUpsertOwnedApps).toHaveBeenCalledWith([
      { id: DEFAULT_RESEARCH_APP_ID, kind: "research", name: "Research" },
    ]);
    expect(response.json?.data.map((item: any) => item.id)).toEqual(["2", "1"]);
    expect(mockFetchOwnedAppSnapshotsFromApi).not.toHaveBeenCalled();
  });

  it("validates app-creation payloads", async () => {
    const invalidJson = await request({
      method: "POST",
      path: "/api/apps",
      body: "not-an-object" as any,
    });
    expect(invalidJson.statusCode).toBe(400);

    const invalidType = await request({
      method: "POST",
      path: "/api/apps",
      body: { type: "bad" },
    });
    expect(invalidType.statusCode).toBe(400);

    const invalidAppId = await request({
      method: "POST",
      path: "/api/apps",
      body: { type: "app", appId: "abc" },
    });
    expect(invalidAppId.statusCode).toBe(400);

    const missingResearchName = await request({
      method: "POST",
      path: "/api/apps",
      body: { type: "research", name: "  " },
    });
    expect(missingResearchName.statusCode).toBe(400);
  });

  it("deletes an app and clears its keyword associations", async () => {
    mockGetOwnedAppById.mockReturnValue({
      id: "123",
      kind: "owned",
      name: "Owned App",
    } as any);
    mockDeleteAppKeywordsByAppId.mockReturnValue(3);
    mockDeleteOwnedAppById.mockReturnValue(1);

    const response = await request({
      method: "DELETE",
      path: "/api/apps",
      body: { appId: "123" },
    });

    expect(response.statusCode).toBe(200);
    expect(mockDeleteAppKeywordsByAppId).toHaveBeenCalledWith("123");
    expect(mockDeleteOwnedAppById).toHaveBeenCalledWith("123");
    expect(response.json).toEqual({
      success: true,
      data: {
        id: "123",
        removedKeywordCount: 3,
      },
    });
  });

  it("rejects deleting the default research app", async () => {
    const response = await request({
      method: "DELETE",
      path: "/api/apps",
      body: { appId: DEFAULT_RESEARCH_APP_ID },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json?.errorCode).toBe("INVALID_REQUEST");
    expect(mockDeleteAppKeywordsByAppId).not.toHaveBeenCalled();
    expect(mockDeleteOwnedAppById).not.toHaveBeenCalled();
  });

  it("rejects oversized JSON payloads", async () => {
    const hugeName = "a".repeat(1024 * 1024 + 10);
    const response = await request({
      method: "POST",
      path: "/api/apps",
      body: { type: "research", name: hugeName },
    });

    expect(response.statusCode).toBe(413);
    expect(response.json).toEqual({
      success: false,
      errorCode: "PAYLOAD_TOO_LARGE",
      error: "Request payload is too large.",
    });
  });

  it("creates research app with slug collision suffix", async () => {
    mockGetOwnedAppById.mockImplementation((id: string) => {
      if (id === DEFAULT_RESEARCH_APP_ID) return { id, name: "Research" } as any;
      if (id === "research:my-ideas") return { id, name: "My Ideas" } as any;
      return null;
    });

    const response = await request({
      method: "POST",
      path: "/api/apps",
      body: { type: "research", name: "My Ideas" },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json).toEqual({
      success: true,
      data: {
        id: "research:my-ideas-2",
        name: "My Ideas",
      },
    });
    expect(mockUpsertOwnedApps).toHaveBeenCalledWith([
      { id: "research:my-ideas-2", kind: "research", name: "My Ideas" },
    ]);
  });

  it("creates manual app and hydrates name from app docs", async () => {
    jest.mocked(createOwnedAppIfMissing).mockReturnValue({
      id: "123", instanceId: "current", name: "123",
    } as any);
    mockGetOwnedAppById.mockReturnValue({
      id: "123", instanceId: "current", name: "Hydrated Name",
    } as any);
    mockFetchOwnedAppSnapshotsFromApi.mockResolvedValue([
      {
        id: "123",
        name: "Hydrated Name",
        averageUserRating: 4.4,
        userRatingCount: 100,
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    ] as any);

    const response = await request({
      method: "POST",
      path: "/api/apps",
      body: { type: "app", appId: "123" },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json).toEqual({
      success: true,
      data: {
        id: "123",
        name: "Hydrated Name",
      },
    });
    expect(createOwnedAppIfMissing).toHaveBeenCalledWith("123", "US");
    expect(mockUpdateOwnedAppSnapshots).toHaveBeenCalledWith("US", [
      {
        id: "123",
        instanceId: "current",
        name: "Hydrated Name",
        averageUserRating: 4.4,
        userRatingCount: 100,
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    ]);
  });

  it("serves cached apps during hydration and keeps late metadata scoped to the original record", async () => {
    mockListOwnedApps.mockReturnValue([
      { id: "123", name: "Original", kind: "owned", instanceId: "original" } as any,
    ]);
    let releaseLookup!: (docs: Awaited<ReturnType<typeof fetchOwnedAppSnapshotsFromApi>>) => void;
    let started!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { started = resolve; });
    mockFetchOwnedAppSnapshotsFromApi.mockImplementationOnce(() => new Promise((resolve) => {
      releaseLookup = resolve;
      started();
    }));

    const pending = request({ method: "GET", path: "/api/apps/metadata" });
    await lookupStarted;
    const cached = await request({ method: "GET", path: "/api/apps" });
    expect(cached.json?.data).toMatchObject([{ id: "123", name: "Original" }]);
    mockListOwnedApps.mockReturnValue([
      { id: "123", name: "Replacement", kind: "owned", instanceId: "replacement" } as any,
    ]);
    const staleSnapshot = {
      id: "123", name: "Late name", averageUserRating: 4, userRatingCount: 3, expiresAt: "2099-01-01T00:00:00Z",
    };
    releaseLookup([staleSnapshot]);

    const response = await pending;
    expect(mockUpdateOwnedAppSnapshots).toHaveBeenCalledWith("US", [
      { ...staleSnapshot, instanceId: "original" },
    ]);
    expect(response.statusCode).toBe(200);
    expect(response.json?.data).toEqual([]);
    const current = await request({ method: "GET", path: "/api/apps" });
    expect(current.json?.data).toMatchObject([
      { id: "123", name: "Replacement", instanceId: "replacement" },
    ]);
  });

  it("shares and limits background metadata lookups, and returns successful updates after a failure", async () => {
    const staleApps = Array.from({ length: 6 }, (_, index) => ({
      id: String(index + 1), name: "Cached", kind: "owned", instanceId: `app-${index + 1}`,
    }));
    mockListOwnedApps.mockReturnValue([
      ...staleApps,
      { id: "100", kind: "owned", instanceId: "fresh", lastFetchedAt: new Date().toISOString() },
      { id: "research", kind: "research", instanceId: "research" },
    ] as any);

    let started!: () => void;
    const firstWaveStarted = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const firstWave = new Promise<void>((resolve) => { release = resolve; });
    let active = 0;
    let peak = 0;
    mockFetchOwnedAppSnapshotsFromApi.mockImplementation(async (_country, [id]) => {
      active++;
      peak = Math.max(active, peak);
      if (active === 4) started();
      try {
        await firstWave;
        if (id === "1") throw new Error("Fixture Apple lookup failed");
        return [{ id, name: "Hydrated", averageUserRating: 4, userRatingCount: 3, expiresAt: "2099-01-01T00:00:00Z" }];
      } finally {
        active--;
      }
    });
    mockUpdateOwnedAppSnapshots.mockImplementation((_country, updates) =>
      updates.map((app) => ({ ...app, lastFetchedAt: new Date().toISOString() })) as any
    );

    const first = request({ method: "GET", path: "/api/apps/metadata" });
    await firstWaveStarted;
    const second = request({ method: "GET", path: "/api/apps/metadata" });
    expect(mockFetchOwnedAppSnapshotsFromApi).toHaveBeenCalledTimes(4);
    release();

    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.statusCode).toBe(200);
    expect(firstResponse.json.data.map(({ id }: { id: string }) => id)).toEqual(["2", "3", "4", "5", "6"]);
    expect(secondResponse.json).toEqual(firstResponse.json);
    expect(peak).toBe(4);
    expect(mockFetchOwnedAppSnapshotsFromApi.mock.calls.map(([, ids]) => ids)).toEqual(
      staleApps.map(({ id }) => [id])
    );
  });

  it("returns auth status and starts dashboard auth without requiring a tty", async () => {
    const status = await request({
      method: "GET",
      path: "/api/aso/auth/status",
    });
    expect(status.statusCode).toBe(200);
    expect(status.json?.data).toEqual(
      expect.objectContaining({
        status: expect.any(String),
        canPrompt: expect.any(Boolean),
      })
    );

    const start = await request({
      method: "POST",
      path: "/api/aso/auth/start",
    });
    expect(start.statusCode).toBe(202);
    expect(start.json?.data).toEqual(
      expect.objectContaining({
        status: "in_progress",
        pendingPrompt: null,
      })
    );
    expect(mockReAuthenticate).toHaveBeenCalledWith(
      expect.objectContaining({ rememberCredentialsByDefault: true })
    );
  });

  it("returns auth-in-progress when auth start is requested concurrently", async () => {
    const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdoutDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    let resolveAuth: ((value: string) => void) | null = null;
    mockReAuthenticate.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveAuth = resolve;
        })
    );
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });

    try {
      const first = await request({
        method: "POST",
        path: "/api/aso/auth/start",
      });
      expect(first.statusCode).toBe(202);

      const second = await request({
        method: "POST",
        path: "/api/aso/auth/start",
      });
      expect(second.statusCode).toBe(409);
      expect(second.json?.errorCode).toBe("AUTH_IN_PROGRESS");
    } finally {
      const releaseAuth = resolveAuth as ((value: string) => void) | null;
      if (releaseAuth) {
        releaseAuth("ok");
      }
      await new Promise((resolve) => setImmediate(resolve));
      if (stdinDescriptor) {
        Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
      }
      if (stdoutDescriptor) {
        Object.defineProperty(process.stdout, "isTTY", stdoutDescriptor);
      }
    }
  });

  it("rejects a delayed auth answer when the next prompt has the same kind", async () => {
    const answers: unknown[] = [];
    const prompt = { kind: "verification_code" as const, title: "Verification code", message: "Enter code", digits: 6 };
    mockReAuthenticate.mockImplementationOnce(async (options) => {
      answers.push(await options?.promptHandler?.prompt(prompt));
      answers.push(await options?.promptHandler?.prompt(prompt));
      return "ok";
    });
    const start = await request({ method: "POST", path: "/api/aso/auth/start" });
    expect(start.statusCode).toBe(202);
    const firstId = start.json.data.pendingPrompt.id;
    const respond = (promptId: string, code: string) => request({
      method: "POST", path: "/api/aso/auth/respond",
      body: { promptId, kind: "verification_code", code },
    });
    const invalid = await respond(firstId, "12345");
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json.errorCode).toBe("INVALID_PROMPT_RESPONSE");
    expect((await respond(firstId, "123456")).statusCode).toBe(202);

    const current = await request({ method: "GET", path: "/api/aso/auth/status" });
    const secondId = current.json.data.pendingPrompt.id;
    expect(secondId).not.toBe(firstId);
    const stale = await respond(firstId, "123456");
    expect(stale.statusCode).toBe(409);
    expect(stale.json.errorCode).toBe("PROMPT_CHANGED");
    expect(answers).toEqual([{ kind: "verification_code", code: "123456" }]);
    expect((await respond(secondId, "654321")).statusCode).toBe(202);
    expect(answers).toHaveLength(2);
  });

  it("retries failed forced setup with a new prompt and starts refresh after saving", async () => {
    const start = (force = false) => request({
      method: "POST", path: force ? "/api/aso/setup/start?force=1" : "/api/aso/setup/start",
    });
    const status = () => request({ method: "GET", path: "/api/aso/setup/status" });
    const respond = (promptId: string, adamId: string) => request({
      method: "POST", path: "/api/aso/setup/respond", body: { promptId, kind: "primary_app_id", adamId },
    });

    saveAsoAdamId("1111111111");
    try {
      const initial = await start(true);
      expect(initial.statusCode).toBe(202);
      const { operationId, pendingPrompt } = initial.json.data;
      expect(pendingPrompt).toMatchObject({ kind: "primary_app_id", defaultValue: "1111111111" });
      const overlapping = await start(true);
      expect(overlapping.statusCode).toBe(409);
      expect(overlapping.json).toMatchObject({ errorCode: "SETUP_IN_PROGRESS", operationId });

      expect((await respond(pendingPrompt.id, "invalid")).statusCode).toBe(202);
      await new Promise((resolve) => setImmediate(resolve));
      expect((await status()).json.data).toMatchObject({
        status: "failed", isRequired: true, pendingPrompt: null,
        lastError: expect.stringContaining("Invalid Primary App ID"),
      });
      expect(reportBugsnagError).toHaveBeenCalledTimes(1);
      expect(mockDiscoverRefresh).not.toHaveBeenCalled();

      const retry = await start();
      expect(retry.statusCode).toBe(202);
      const nextPrompt = retry.json.data.pendingPrompt;
      expect(nextPrompt.kind).toBe(pendingPrompt.kind);
      expect(nextPrompt.id).not.toBe(pendingPrompt.id);
      expect(retry.json.data.operationId).not.toBe(operationId);

      const stale = await respond(pendingPrompt.id, "2222222222");
      expect(stale.statusCode).toBe(409);
      expect(stale.json.errorCode).toBe("PROMPT_CHANGED");
      expect((await status()).json.data.pendingPrompt.id).toBe(nextPrompt.id);
      expect(getConfiguredAsoAdamId()).toBe("1111111111");

      expect((await respond(nextPrompt.id, "3333333333")).statusCode).toBe(202);
      await new Promise((resolve) => setImmediate(resolve));
      expect((await status()).json.data).toMatchObject({
        status: "succeeded", isRequired: false, pendingPrompt: null, lastError: null,
      });
      expect(getConfiguredAsoAdamId()).toBe("3333333333");
      expect(mockDiscoverRefresh).toHaveBeenCalledTimes(1);
    } finally {
      resetAsoAdamIdRuntimeOverrideForTests();
    }
  });

  it("returns keywords with app-specific positions and failure metadata", async () => {
    mockGetDb.mockReturnValue(
      createPagedKeywordDbMock({
        summary: {
          total_count: 1,
          failed_count: 1,
          pending_count: 0,
        },
        filteredCount: 1,
        rows: [
          {
            normalized_keyword: "term",
            keyword: "term",
            popularity: 42,
            difficulty_score: null,
            min_difficulty_score: null,
            is_brand_keyword: null,
            app_count: 10,
            keyword_match: "titleExactPhrase",
            ordered_app_ids: JSON.stringify(["app-1", "app-2"]),
            is_favorite: 0,
            notes: "Full app-specific notes\nincluding another line",
            created_at: "2026-03-12T00:00:00.000Z",
            added_at: "2026-03-11T00:00:00.000Z",
            updated_at: "2026-03-12T00:00:00.000Z",
            order_expires_at: "2026-03-13T00:00:00.000Z",
            popularity_expires_at: "2026-03-13T00:00:00.000Z",
            current_position: 2,
            failure_stage: "enrichment",
            failure_reason_code: "FAILED",
            failure_message: "boom",
            failure_status_code: 500,
            failure_retryable: 1,
            failure_attempts: 2,
            failure_request_id: "req-1",
            failure_updated_at: "2026-03-12T00:00:00.000Z",
          },
        ],
        associations: [
          {
            app_id: "app-2",
            keyword: "term",
            previous_position: 4,
          },
        ],
      }) as any
    );

    const response = await request({
      method: "GET",
      path: "/api/aso/keywords?country=US&appId=app-2",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.data).toEqual(
      expect.objectContaining({
        page: 1,
        totalCount: 1,
        totalPages: 1,
        associatedCount: 1,
        failedCount: 1,
        pendingCount: 0,
        items: [
          expect.objectContaining({
            keyword: "term",
            notes: "Full app-specific notes\nincluding another line",
            addedAt: "2026-03-11T00:00:00.000Z",
            keywordStatus: "failed",
            positions: [
              {
                appId: "app-2",
                previousPosition: 4,
                currentPosition: 2,
              },
            ],
            failure: expect.objectContaining({
              reasonCode: "FAILED",
            }),
          }),
        ],
      })
    );
    expect(mockLogger.debug).not.toHaveBeenCalled();
  });

  it("returns app-associated failed keywords even when keyword cache row is missing", async () => {
    mockGetDb.mockReturnValue(
      createPagedKeywordDbMock({
        summary: {
          total_count: 1,
          failed_count: 1,
          pending_count: 0,
        },
        filteredCount: 1,
        rows: [
          {
            normalized_keyword: "lost-term",
            keyword: "lost-term",
            popularity: null,
            difficulty_score: null,
            min_difficulty_score: null,
            is_brand_keyword: null,
            app_count: null,
            keyword_match: "none",
            ordered_app_ids: JSON.stringify([]),
            is_favorite: 0,
            created_at: "2026-03-12T00:00:00.000Z",
            added_at: "2026-03-10T00:00:00.000Z",
            updated_at: "2026-03-12T00:00:00.000Z",
            order_expires_at: "2026-03-12T00:00:00.000Z",
            popularity_expires_at: "2026-03-12T00:00:00.000Z",
            current_position: null,
            failure_stage: "popularity",
            failure_reason_code: "FAILED",
            failure_message: "upstream failed",
            failure_status_code: 500,
            failure_retryable: 1,
            failure_attempts: 1,
            failure_request_id: "req-2",
            failure_updated_at: "2026-03-12T00:00:00.000Z",
          },
        ],
        associations: [
          {
            app_id: "app-2",
            keyword: "lost-term",
            previous_position: 3,
          },
        ],
      }) as any
    );

    const response = await request({
      method: "GET",
      path: "/api/aso/keywords?country=US&appId=app-2",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.data).toEqual(
      expect.objectContaining({
        page: 1,
        totalCount: 1,
        totalPages: 1,
        associatedCount: 1,
        failedCount: 1,
        pendingCount: 0,
        items: [
          expect.objectContaining({
            keyword: "lost-term",
            popularity: null,
            difficultyScore: null,
            addedAt: "2026-03-10T00:00:00.000Z",
            keywordStatus: "failed",
            positions: [
              {
                appId: "app-2",
                previousPosition: 3,
                currentPosition: null,
              },
            ],
            failure: expect.objectContaining({
              stage: "popularity",
              reasonCode: "FAILED",
            }),
          }),
        ],
      })
    );
  });

  it("sorts keyword reads by app-specific added timestamp", async () => {
    const dbMock = createPagedKeywordDbMock({
      summary: {
        total_count: 1,
        failed_count: 0,
        pending_count: 0,
      },
      filteredCount: 1,
      rows: [
        {
          normalized_keyword: "term",
          keyword: "term",
          popularity: 42,
          difficulty_score: 12,
          min_difficulty_score: 10,
          is_brand_keyword: 0,
          app_count: 10,
          keyword_match: "titleExactPhrase",
          ordered_app_ids: JSON.stringify(["app-2"]),
          is_favorite: 0,
          created_at: "2026-03-12T00:00:00.000Z",
          added_at: "2026-03-11T00:00:00.000Z",
          updated_at: "2026-03-12T00:00:00.000Z",
          order_expires_at: "2026-03-13T00:00:00.000Z",
          popularity_expires_at: "2026-03-13T00:00:00.000Z",
          current_position: 1,
          failure_stage: null,
          failure_reason_code: null,
          failure_message: null,
          failure_status_code: null,
          failure_retryable: null,
          failure_attempts: null,
          failure_request_id: null,
          failure_updated_at: null,
        },
      ],
      associations: [
        {
          app_id: "app-2",
          keyword: "term",
          previous_position: 2,
        },
      ],
    });
    mockGetDb.mockReturnValue(dbMock as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/keywords?country=US&appId=app-2&sortBy=addedAt&sortDir=asc",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.data.items[0]).toEqual(
      expect.objectContaining({
        keyword: "term",
        addedAt: "2026-03-11T00:00:00.000Z",
      })
    );
    expect(
      dbMock.prepare.mock.calls.some(([sql]) =>
        String(sql).includes("ORDER BY added_at IS NULL ASC, added_at ASC")
      )
    ).toBe(true);
  });

  it("requires appId for keyword reads", async () => {
    const response = await request({
      method: "GET",
      path: "/api/aso/keywords?country=US",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json).toEqual({
      success: false,
      errorCode: "INVALID_REQUEST",
      error: "Please provide a valid appId.",
    });
  });

  it("returns app keyword position history points", async () => {
    mockListAppKeywordPositionHistory.mockReturnValue([
      {
        appId: "app-2",
        keyword: "term",
        country: "US",
        position: 11,
        capturedAt: "2026-04-10T00:00:00.000Z",
      },
      {
        appId: "app-2",
        keyword: "term",
        country: "US",
        position: 7,
        capturedAt: "2026-04-11T00:00:00.000Z",
      },
    ]);

    const response = await request({
      method: "GET",
      path: "/api/aso/keywords/history?country=US&appId=app-2&keyword=term",
    });

    expect(response.statusCode).toBe(200);
    expect(mockListAppKeywordPositionHistory).toHaveBeenCalledWith(
      "app-2",
      "term",
      "US"
    );
    expect(response.json?.data).toEqual({
      appId: "app-2",
      keyword: "term",
      points: [
        {
          capturedAt: "2026-04-10T00:00:00.000Z",
          position: 11,
        },
        {
          capturedAt: "2026-04-11T00:00:00.000Z",
          position: 7,
        },
      ],
    });
  });

  it("validates history request query params", async () => {
    const response = await request({
      method: "GET",
      path: "/api/aso/keywords/history?country=US&appId=app-2",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json).toEqual({
      success: false,
      errorCode: "INVALID_REQUEST",
      error: "Please provide appId and keyword.",
    });
  });

  it("handles top-apps validation and hydration", async () => {
    const missingKeyword = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US",
    });
    expect(missingKeyword.statusCode).toBe(400);

    const notFound = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term",
    });
    expect(notFound.statusCode).toBe(404);

    mockGetKeyword.mockReturnValue({
      keyword: "term",
      orderedAppIds: ["a1", "a2"],
    } as any);
    mockGetCompetitorAppDocs
      .mockReturnValueOnce([
        {
          appId: "a1",
          name: "Old A1",
          averageUserRating: 0,
          userRatingCount: 0,
          expiresAt: "2020-01-01T00:00:00.000Z",
        },
      ] as any)
      .mockReturnValue([
        {
          appId: "a1",
          name: "New A1",
          averageUserRating: 4.5,
          userRatingCount: 120,
        },
        {
          appId: "a2",
          name: "New A2",
          averageUserRating: 4.1,
          userRatingCount: 80,
        },
      ] as any);
    mockGetAsoAppDocsLocal.mockResolvedValue([
      {
        appId: "a1",
        country: "US",
        name: "New A1",
        averageUserRating: 4.5,
        userRatingCount: 120,
      },
      {
        appId: "a2",
        country: "US",
        name: "New A2",
        averageUserRating: 4.1,
        userRatingCount: 80,
      },
    ] as any);

    const hydrated = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term&limit=2",
    });

    expect(hydrated.statusCode).toBe(200);
    expect(hydrated.json?.data.keyword).toBe("term");
    expect(hydrated.json?.data.appDocs).toHaveLength(2);
    expect(mockUpsertCompetitorAppDocs).toHaveBeenCalled();
  });

  it("fetches and caches missing Sensor Tower metrics for displayed top apps", async () => {
    mockGetKeyword.mockReturnValue({
      keyword: "term",
      orderedAppIds: ["6759623397"],
    } as any);
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "6759623397",
        name: "Top App",
        averageUserRating: 4.5,
        userRatingCount: 10,
      },
    ] as any);
    mockFetchSensorTowerMetricsForApps.mockResolvedValue(
      new Map([
        [
          "6759623397",
          { lastMonthDownloads: "100k", lastMonthRevenue: "$50k" },
        ],
      ])
    );

    const response = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term&limit=1",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.data.appDocs).toEqual([
      expect.objectContaining({
        appId: "6759623397",
        lastMonthDownloads: "100k",
        lastMonthRevenue: "$50k",
      }),
    ]);
    expect(mockFetchSensorTowerMetricsForApps).toHaveBeenCalledWith(
      ["6759623397"],
      expect.any(Function)
    );
    expect(mockUpsertSensorTowerAppMetrics).toHaveBeenCalledWith([
      {
        appId: "6759623397",
        lastMonthDownloads: "100k",
        lastMonthRevenue: "$50k",
      },
    ]);
  });

  it("reuses fresh Sensor Tower metrics without making an API request", async () => {
    mockGetKeyword.mockReturnValue({
      keyword: "term",
      orderedAppIds: ["6759623397"],
    } as any);
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "6759623397",
        name: "Top App",
        averageUserRating: 4.5,
        userRatingCount: 10,
      },
    ] as any);
    mockGetSensorTowerAppMetrics.mockReturnValue([
      {
        appId: "6759623397",
        lastMonthDownloads: "90k",
        lastMonthRevenue: "$40k",
        fetchedAt: "2099-01-01T00:00:00.000Z",
      },
    ]);

    const response = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term&limit=1",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.data.appDocs[0]).toEqual(
      expect.objectContaining({
        lastMonthDownloads: "90k",
        lastMonthRevenue: "$40k",
      })
    );
    expect(mockFetchSensorTowerMetricsForApps).not.toHaveBeenCalled();
    expect(mockUpsertSensorTowerAppMetrics).not.toHaveBeenCalled();
  });

  it("refreshes only stale Sensor Tower metrics and preserves fresh entries", async () => {
    mockGetKeyword.mockReturnValue({
      keyword: "term",
      orderedAppIds: ["1", "2"],
    } as any);
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "1",
        name: "Fresh App",
        averageUserRating: 4.5,
        userRatingCount: 10,
      },
      {
        appId: "2",
        name: "Stale App",
        averageUserRating: 4.4,
        userRatingCount: 20,
      },
    ] as any);
    mockGetSensorTowerAppMetrics.mockReturnValue([
      {
        appId: "1",
        lastMonthDownloads: "10k",
        lastMonthRevenue: "$5k",
        fetchedAt: "2099-01-01T00:00:00.000Z",
      },
      {
        appId: "2",
        lastMonthDownloads: "20k",
        lastMonthRevenue: "$8k",
        fetchedAt: "2000-01-01T00:00:00.000Z",
      },
    ]);
    mockFetchSensorTowerMetricsForApps.mockResolvedValue(
      new Map([
        ["2", { lastMonthDownloads: "30k", lastMonthRevenue: "$12k" }],
      ])
    );

    const response = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term&limit=2",
    });

    expect(mockFetchSensorTowerMetricsForApps).toHaveBeenCalledWith(
      ["2"],
      expect.any(Function)
    );
    expect(response.json?.data.appDocs).toEqual([
      expect.objectContaining({
        appId: "1",
        lastMonthDownloads: "10k",
        lastMonthRevenue: "$5k",
      }),
      expect.objectContaining({
        appId: "2",
        lastMonthDownloads: "30k",
        lastMonthRevenue: "$12k",
      }),
    ]);
    expect(mockUpsertSensorTowerAppMetrics).toHaveBeenCalledWith([
      {
        appId: "2",
        lastMonthDownloads: "30k",
        lastMonthRevenue: "$12k",
      },
    ]);
  });

  it("falls back to stale Sensor Tower metrics when refresh fails", async () => {
    mockGetKeyword.mockReturnValue({
      keyword: "term",
      orderedAppIds: ["6759623397"],
    } as any);
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "6759623397",
        name: "Top App",
        averageUserRating: 4.5,
        userRatingCount: 10,
      },
    ] as any);
    mockGetSensorTowerAppMetrics.mockReturnValue([
      {
        appId: "6759623397",
        lastMonthDownloads: "80k",
        lastMonthRevenue: "$35k",
        fetchedAt: "2000-01-01T00:00:00.000Z",
      },
    ]);
    mockFetchSensorTowerMetricsForApps.mockResolvedValue(new Map());

    const response = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term&limit=1",
    });

    expect(response.json?.data.appDocs[0]).toEqual(
      expect.objectContaining({
        lastMonthDownloads: "80k",
        lastMonthRevenue: "$35k",
      })
    );
    expect(mockFetchSensorTowerMetricsForApps).toHaveBeenCalled();
    expect(mockUpsertSensorTowerAppMetrics).not.toHaveBeenCalled();
  });

  it("refreshes stale top-app keyword order before reading app docs", async () => {
    mockGetKeyword
      .mockReturnValueOnce({
        keyword: "term",
        orderExpiresAt: "2000-01-01T00:00:00.000Z",
        orderedAppIds: ["old1"],
      } as any)
      .mockReturnValue({
        keyword: "term",
        orderExpiresAt: "2099-01-01T00:00:00.000Z",
        orderedAppIds: ["a1", "a2"],
      } as any);
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "a1",
        name: "Fresh A1",
        averageUserRating: 4.6,
        userRatingCount: 220,
        releaseDate: "2024-01-01",
        currentVersionReleaseDate: "2026-01-01",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
      {
        appId: "a2",
        name: "Fresh A2",
        averageUserRating: 4.1,
        userRatingCount: 110,
        releaseDate: "2024-02-01",
        currentVersionReleaseDate: "2026-02-01",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    ] as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term&limit=2",
    });

    expect(response.statusCode).toBe(200);
    expect(mockRefreshOrder).toHaveBeenCalledWith("US", ["term"], {
      preserveUpdatedAt: true,
    });
    expect(mockGetCompetitorAppDocs).toHaveBeenCalledWith("US", ["a1", "a2"]);
  });

  it("does not refresh top-app keyword order when order TTL is fresh", async () => {
    mockGetKeyword.mockReturnValue({
      keyword: "term",
      orderExpiresAt: "2099-01-01T00:00:00.000Z",
      orderedAppIds: ["a1"],
    } as any);
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "a1",
        name: "Fresh A1",
        averageUserRating: 4.6,
        userRatingCount: 220,
        releaseDate: "2024-01-01",
        currentVersionReleaseDate: "2026-01-01",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    ] as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term&limit=1",
    });

    expect(response.statusCode).toBe(200);
    expect(mockRefreshOrder).not.toHaveBeenCalled();
  });

  it("handles percent-containing top-app keywords without throwing", async () => {
    const response = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=%25",
    });

    expect(response.statusCode).toBe(404);
    expect(response.json?.errorCode).toBe("NOT_FOUND");
  });

  it("rehydrates top apps when cached docs are fresh but missing dates", async () => {
    mockGetKeyword.mockReturnValue({
      keyword: "term",
      orderedAppIds: ["a1"],
    } as any);
    mockGetCompetitorAppDocs
      .mockReturnValueOnce([
        {
          appId: "a1",
          name: "Cached A1",
          averageUserRating: 4.2,
          userRatingCount: 200,
          releaseDate: null,
          currentVersionReleaseDate: null,
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      ] as any)
      .mockReturnValue([
        {
          appId: "a1",
          name: "Hydrated A1",
          averageUserRating: 4.6,
          userRatingCount: 320,
          releaseDate: "2024-01-01",
          currentVersionReleaseDate: "2026-01-01",
          expiresAt: "2099-12-31T00:00:00.000Z",
        },
      ] as any);
    mockGetAsoAppDocsLocal.mockResolvedValue([
      {
        appId: "a1",
        country: "US",
        name: "Hydrated A1",
        averageUserRating: 4.6,
        userRatingCount: 320,
        releaseDate: "2024-01-01",
        currentVersionReleaseDate: "2026-01-01",
        expiresAt: "2099-12-31T00:00:00.000Z",
      },
    ] as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/top-apps?country=US&keyword=term&limit=1",
    });

    expect(response.statusCode).toBe(200);
    expect(mockGetAsoAppDocsLocal).toHaveBeenCalledWith("US", ["a1"]);
    expect(mockUpsertCompetitorAppDocs).toHaveBeenCalledWith(
      "US",
      expect.arrayContaining([
        expect.objectContaining({
          appId: "a1",
          releaseDate: "2024-01-01",
          currentVersionReleaseDate: "2026-01-01",
        }),
      ])
    );
  });

  it("searches apps by term and supports numeric app-id lookup", async () => {
    mockRefreshAsoKeywordOrderLocal.mockResolvedValue({
      keyword: "focus",
      normalizedKeyword: "focus",
      appCount: 2,
      orderedAppIds: ["a1", "a2"],
      appDocs: [
        {
          appId: "a1",
          country: "US",
          name: "Focus One",
          icon: { template: "https://example.com/a1/{w}x{h}.{f}" },
        },
        {
          appId: "a2",
          country: "US",
          name: "Focus Two",
          iconArtwork: { url: "https://example.com/a2.png" },
        },
      ],
    } as any);

    const searchByTerm = await request({
      method: "GET",
      path: "/api/aso/apps/search?country=US&term=focus&limit=2",
    });

    expect(searchByTerm.statusCode).toBe(200);
    expect(searchByTerm.json?.data).toEqual({
      term: "focus",
      appDocs: [
        {
          appId: "a1",
          name: "Focus One",
          icon: { template: "https://example.com/a1/{w}x{h}.{f}" },
        },
        {
          appId: "a2",
          name: "Focus Two",
          iconArtwork: { url: "https://example.com/a2.png" },
        },
      ],
    });
    expect(mockRefreshAsoKeywordOrderLocal).toHaveBeenCalledWith("US", "focus");
    expect(mockGetAsoAppDocsLocal).not.toHaveBeenCalled();

    mockRefreshAsoKeywordOrderLocal.mockClear();
    mockGetAsoAppDocsLocal.mockResolvedValueOnce([
      {
        appId: "123",
        country: "US",
        name: "Focus App",
        iconArtwork: { url: "https://example.com/123.png" },
      },
    ] as any);

    const searchById = await request({
      method: "GET",
      path: "/api/aso/apps/search?country=US&term=123",
    });
    expect(searchById.statusCode).toBe(200);
    expect(searchById.json?.data).toEqual({
      term: "123",
      appDocs: [
        {
          appId: "123",
          name: "Focus App",
          iconArtwork: { url: "https://example.com/123.png" },
        },
      ],
    });
    expect(mockGetAsoAppDocsLocal).toHaveBeenCalledWith("US", ["123"]);
    expect(mockRefreshAsoKeywordOrderLocal).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "failed"])(
    "retains an app-id candidate when metadata lookup is %s",
    async (outcome) => {
      if (outcome === "failed") {
        mockGetAsoAppDocsLocal.mockRejectedValueOnce(new Error("Lookup failed"));
      } else {
        mockGetAsoAppDocsLocal.mockResolvedValueOnce([]);
      }

      const response = await request({
        method: "GET",
        path: "/api/aso/apps/search?country=GB&term=123",
      });

      expect(response.statusCode).toBe(200);
      expect(response.json?.data).toEqual({
        term: "123",
        appDocs: [{ appId: "123", name: "123" }],
      });
      expect(mockGetAsoAppDocsLocal).toHaveBeenCalledWith("GB", ["123"]);
      expect(mockRefreshAsoKeywordOrderLocal).not.toHaveBeenCalled();
    }
  );

  it("returns retained search documents when order resolution fails", async () => {
    mockRefreshAsoKeywordOrderLocal.mockResolvedValue({
      keyword: "focus",
      normalizedKeyword: "focus",
      appCount: null,
      orderedAppIds: null,
      appDocs: [
        {
          appId: "a2",
          country: "US",
          name: "Focus Two",
          iconArtwork: { url: "https://example.com/a2.png" },
        },
        {
          appId: "a1",
          country: "US",
          name: "Focus One",
          icon: { template: "https://example.com/a1/{w}x{h}.{f}" },
        },
      ],
    } as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/apps/search?country=US&term=focus&limit=10",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.data).toEqual({
      term: "focus",
      appDocs: [
        {
          appId: "a2",
          name: "Focus Two",
          iconArtwork: { url: "https://example.com/a2.png" },
        },
        {
          appId: "a1",
          name: "Focus One",
          icon: { template: "https://example.com/a1/{w}x{h}.{f}" },
        },
      ],
    });
    expect(mockGetAsoAppDocsLocal).not.toHaveBeenCalled();
  });

  it("returns an empty search result without a warning when documents are unavailable", async () => {
    mockRefreshAsoKeywordOrderLocal.mockResolvedValue({
      keyword: "focus",
      normalizedKeyword: "focus",
      appCount: 2,
      orderedAppIds: ["a1", "a2"],
      appDocs: [],
    } as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/apps/search?country=US&term=focus&limit=10",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json?.data).toEqual({
      term: "focus",
      appDocs: [],
    });
    expect(mockGetAsoAppDocsLocal).not.toHaveBeenCalled();
  });

  it("serves competitor apps endpoint and delete keyword endpoint", async () => {
    const emptyApps = await request({
      method: "GET",
      path: "/api/aso/apps?country=US",
    });
    expect(emptyApps.statusCode).toBe(200);
    expect(emptyApps.json?.data).toEqual([]);

    mockGetCompetitorAppDocs
      .mockReturnValueOnce([
        {
          appId: "a1",
          name: "Stale",
          expiresAt: "2020-01-01T00:00:00.000Z",
        },
      ] as any)
      .mockReturnValue([
        {
          appId: "a1",
          name: "Fresh",
        },
      ] as any);
    mockGetAsoAppDocsLocal.mockResolvedValue([
      {
        appId: "a1",
        country: "US",
        name: "Fresh",
        averageUserRating: 4.2,
        userRatingCount: 50,
      },
    ] as any);

    const hydratedApps = await request({
      method: "GET",
      path: "/api/aso/apps?country=US&ids=a1&refresh=true",
    });
    expect(hydratedApps.statusCode).toBe(200);
    expect(hydratedApps.json?.data).toEqual([{ appId: "a1", name: "Fresh" }]);
    expect(mockGetAsoAppDocsLocal).toHaveBeenCalledWith("US", ["a1"], {
      forceLookup: true,
    });
    expect(mockUpsertCompetitorAppDocs).toHaveBeenCalled();

    const deleteInvalid = await request({
      method: "DELETE",
      path: "/api/aso/keywords",
      body: { appId: "app-1", country: "US", keywords: [] },
    });
    expect(deleteInvalid.statusCode).toBe(400);

    mockDeleteAppKeywords.mockReturnValue(2);
    const deleteOk = await request({
      method: "DELETE",
      path: "/api/aso/keywords",
      body: { appId: "app-1", country: "US", keywords: ["one", "two"] },
    });
    expect(deleteOk.statusCode).toBe(200);
    expect(deleteOk.json).toEqual({
      success: true,
      data: { removedCount: 2 },
    });
  });

  it.each(["app-1", "research", "research:ideas"])("updates and clears notes for %s", async (appId) => {
    for (const notes of ["  Free text 📝\nSecond line  ", ""]) {
      const response = await request({
        method: "PATCH",
        path: "/api/aso/keywords/notes",
        body: { appId, keyword: " TERM ", country: "US", notes },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json).toEqual({ success: true, data: { appId, keyword: "term", notes } });
      expect(setAppKeywordNotes).toHaveBeenLastCalledWith(appId, "term", notes, "US");
    }
  });

  it.each([
    { keyword: "term", notes: "text" },
    { appId: "app-1", keyword: "", notes: "text" },
    { appId: "app-1", keyword: "term" },
    { appId: "app-1", keyword: "term", notes: 42 },
    { appId: "app-1", keyword: "term", notes: null },
  ])("rejects invalid notes payloads: %j", async (body) => {
    const response = await request({ method: "PATCH", path: "/api/aso/keywords/notes", body });
    expect(response.statusCode).toBe(400);
    expect(setAppKeywordNotes).not.toHaveBeenCalled();
  });

  it("returns not found when saving notes for a missing association", async () => {
    jest.mocked(setAppKeywordNotes).mockReturnValueOnce(false);
    const response = await request({
      method: "PATCH", path: "/api/aso/keywords/notes",
      body: { appId: "app-1", keyword: "missing", notes: "text" },
    });
    expect(response.statusCode).toBe(404);
  });

  it("updates favorite status for a keyword association", async () => {
    mockSetAppKeywordFavorite.mockReturnValue(true);
    const response = await request({
      method: "POST",
      path: "/api/aso/keywords/favorite",
      body: {
        appId: "app-1",
        country: "US",
        keyword: "term",
        isFavorite: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json).toEqual({
      success: true,
      data: {
        appId: "app-1",
        keyword: "term",
        isFavorite: true,
      },
    });
    expect(mockSetAppKeywordFavorite).toHaveBeenCalledWith(
      "app-1",
      "term",
      true,
      "US"
    );
  });

  it("falls back to cached competitor app docs when hydration fails", async () => {
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "a1",
        name: "Cached App",
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
    ] as any);
    mockGetAsoAppDocsLocal.mockRejectedValueOnce(new Error("Network error"));

    const response = await request({
      method: "GET",
      path: "/api/aso/apps?country=US&ids=a1",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json).toEqual({
      success: true,
      data: [{ appId: "a1", name: "Cached App", expiresAt: "2020-01-01T00:00:00.000Z" }],
    });
  });

  it("rehydrates competitor app docs when release dates are missing", async () => {
    mockGetCompetitorAppDocs
      .mockReturnValueOnce([
        {
          appId: "a1",
          name: "Cached App",
          averageUserRating: 4.4,
          userRatingCount: 320,
          expiresAt: "2099-01-01T00:00:00.000Z",
          releaseDate: null,
          currentVersionReleaseDate: null,
        },
      ] as any)
      .mockReturnValue([
        {
          appId: "a1",
          name: "Hydrated App",
          averageUserRating: 4.7,
          userRatingCount: 900,
          expiresAt: "2099-12-31T00:00:00.000Z",
          releaseDate: "2025-01-01",
          currentVersionReleaseDate: "2026-01-01",
        },
      ] as any);
    mockGetAsoAppDocsLocal.mockResolvedValueOnce([
      {
        appId: "a1",
        country: "US",
        name: "Hydrated App",
        averageUserRating: 4.7,
        userRatingCount: 900,
        releaseDate: "2025-01-01",
        currentVersionReleaseDate: "2026-01-01",
      },
    ] as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/apps?country=US&ids=a1",
    });

    expect(response.statusCode).toBe(200);
    expect(mockGetAsoAppDocsLocal).toHaveBeenCalledWith("US", ["a1"], {
      forceLookup: true,
    });
    expect(mockUpsertCompetitorAppDocs).toHaveBeenCalled();
    expect(response.json?.data).toEqual([
      expect.objectContaining({
        appId: "a1",
        name: "Hydrated App",
      }),
    ]);
  });

  it("keeps cached ratings when rehydrated competitor docs lack them", async () => {
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "a1",
        name: "Cached App",
        averageUserRating: 3.8,
        userRatingCount: 266,
        expiresAt: "2020-01-01T00:00:00.000Z",
        releaseDate: "2010-09-03",
        currentVersionReleaseDate: "2021-01-29",
      },
    ] as any);
    mockGetAsoAppDocsLocal.mockResolvedValueOnce([
      {
        appId: "a1",
        country: "US",
        name: "Hydrated App",
        releaseDate: "2010-09-03",
        currentVersionReleaseDate: "2021-01-29",
      },
    ] as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/apps?country=US&ids=a1",
    });

    expect(response.statusCode).toBe(200);
    expect(mockUpsertCompetitorAppDocs).toHaveBeenCalledWith("US", [
      expect.objectContaining({
        appId: "a1",
        averageUserRating: 3.8,
        userRatingCount: 266,
      }),
    ]);
  });

  it("keeps competitor app docs cached when docs are fresh and complete", async () => {
    mockGetCompetitorAppDocs.mockReturnValue([
      {
        appId: "a1",
        name: "Cached App",
        averageUserRating: 4.2,
        userRatingCount: 200,
        expiresAt: "2099-01-01T00:00:00.000Z",
        releaseDate: "2025-01-01",
        currentVersionReleaseDate: "2026-01-01",
      },
    ] as any);

    const response = await request({
      method: "GET",
      path: "/api/aso/apps?country=US&ids=a1",
    });

    expect(response.statusCode).toBe(200);
    expect(mockGetAsoAppDocsLocal).not.toHaveBeenCalled();
    expect(mockUpsertCompetitorAppDocs).not.toHaveBeenCalled();
    expect(response.json?.data).toEqual([
      expect.objectContaining({
        appId: "a1",
        name: "Cached App",
      }),
    ]);
  });

  it("maps add-keywords errors to public API error codes", async () => {
    jest.mocked(readKeywordTargets).mockImplementation((_appId, _country, keywords) =>
      keywords.map((keyword) => ({ keyword, associationId: null, removalId: null }))
    );
    mockFetchKeywordStage.mockRejectedValueOnce(new Error("Too many requests"));
    const rateLimited = await request({
      method: "POST",
      path: "/api/aso/keywords",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["term"],
      },
    });
    expect(rateLimited.statusCode).toBe(429);
    expect(rateLimited.json?.errorCode).toBe("RATE_LIMITED");

    mockFetchKeywordStage.mockRejectedValueOnce(new Error("Network unavailable"));
    const networkError = await request({
      method: "POST",
      path: "/api/aso/keywords",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["term-2"],
      },
    });
    expect(networkError.statusCode).toBe(500);
    expect(networkError.json?.errorCode).toBe("NETWORK_ERROR");
  });

  it.each(["{", "null", "false", "[]", '{"keywords":"term"}'])(
    "rejects an invalid keyword request body %s",
    async (rawBody) => {
      const response = await request({ method: "POST", path: "/api/aso/keywords", rawBody });
      expect(response.statusCode).toBe(400);
      expect(response.json).toMatchObject({ success: false, errorCode: "INVALID_REQUEST" });
      expect(mockFetchKeywordStage).not.toHaveBeenCalled();
    }
  );

  it("reports an unexpected keyword workflow error once with its route", async () => {
    const path = "/api/aso/keywords";
    const error = new Error("fixture workflow failure");
    jest.mocked(readKeywordTargets).mockReturnValueOnce([{ keyword: "term", associationId: null, removalId: null }]);
    mockFetchKeywordStage.mockRejectedValueOnce(error);

    const response = await request({ method: "POST", path, body: { appId: "app-1", keywords: ["term"] } });

    expect(response.statusCode).toBe(500);
    expect(response.json).toEqual({ success: false, errorCode: "INTERNAL_ERROR", error: "Failed to add keywords" });
    expect(reportBugsnagError).toHaveBeenCalledTimes(1);
    expect(reportBugsnagError).toHaveBeenCalledWith(error, expect.objectContaining({ method: "POST", path }));
  });

  it("maps inaccessible Primary App ID errors to the reconfigure error code", async () => {
    jest.mocked(readKeywordTargets).mockReturnValueOnce([{ keyword: "term", associationId: null, removalId: null }]);
    mockFetchKeywordStage.mockRejectedValueOnce(
      new Error(
        "Primary App ID 345345 is not accessible for this Apple Ads account. (messageCode=NO_USER_OWNED_APPS_FOUND_CODE)"
      )
    );

    const response = await request({
      method: "POST",
      path: "/api/aso/keywords",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["term"],
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json?.errorCode).toBe("PRIMARY_APP_ID_RECONFIGURE_REQUIRED");
  });

  it("returns auth-required for keyword routes when reauth is required", async () => {
    jest.mocked(readKeywordTargets).mockReturnValueOnce([{ keyword: "failed-term", associationId: null, removalId: null }]);
    mockIsAsoAuthReauthRequiredError.mockReturnValue(true);
    mockFetchKeywordStage.mockRejectedValue(new Error("session expired"));
    mockRetryFailed.mockRejectedValue(new Error("session expired"));
    mockForceRefresh.mockRejectedValue(new Error("session expired"));

    const addKeywords = await request({
      method: "POST",
      path: "/api/aso/keywords",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["failed-term"],
      },
    });
    expect(addKeywords.statusCode).toBe(401);
    expect(addKeywords.json?.errorCode).toBe("AUTH_REQUIRED");

    const retryFailed = await request({
      method: "POST",
      path: "/api/aso/keywords/retry-failed",
      body: {
        appId: "app-1",
        country: "US",
      },
    });
    expect(retryFailed.statusCode).toBe(401);
    expect(retryFailed.json?.errorCode).toBe("AUTH_REQUIRED");

    const forceRefresh = await request({
      method: "POST",
      path: "/api/aso/keywords/force-refresh",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["failed-term"],
      },
    });
    expect(forceRefresh.statusCode).toBe(401);
    expect(forceRefresh.json?.errorCode).toBe("AUTH_REQUIRED");
  });

  it("maps delete-keywords authorization failures", async () => {
    mockDeleteAppKeywords.mockImplementationOnce(() => {
      throw new Error("forbidden");
    });
    const response = await request({
      method: "DELETE",
      path: "/api/aso/keywords",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["term"],
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json?.errorCode).toBe("AUTHORIZATION_FAILED");
  });

  it("returns 404 for unknown API routes", async () => {
    const notFoundApi = await request({
      method: "GET",
      path: "/api/unknown-route",
    });
    expect(notFoundApi.statusCode).toBe(404);
    expect(notFoundApi.text).toContain("Not found");
  });
});
