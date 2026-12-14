import { PassThrough } from "stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jest } from "@jest/globals";
import { createAppKeywords, deleteAppKeywords, listByApp } from "../db/app-keywords";
import { deleteKeywordFailures, upsertKeywordFailures } from "../db/aso-keyword-failures";
import { deleteOwnedAppById, upsertOwnedApps } from "../db/owned-apps";
import { closeDbForTests } from "../db/store";
import { keywordPipelineService } from "../services/keywords/keyword-pipeline-service";
import { AsoAuthReauthRequiredError, isAsoAuthReauthRequiredError } from "../services/keywords/aso-popularity-service";
import { asoAuthService } from "../services/auth/aso-auth-service";
import { reportBugsnagError } from "../services/telemetry/error-reporter";
import { createServerRequestHandler } from "./server";
import { createKeywordWorkflows } from "./keyword-workflows";
import { readKeywordTargets } from "./keyword-targets";
import { logger } from "../utils/logger";

jest.mock("./dashboard-db", () => ({
  withDashboardDbWrites: (_background: boolean, operation: () => unknown) => operation(),
  runDashboardDbTask: async (name: string, args: unknown[], { app, keywords }: { app?: unknown; keywords?: unknown } = {}) =>
    jest.requireActual<{
      executeDashboardDbTask: (name: string, args: unknown[], app?: unknown, keywords?: unknown) => unknown;
    }>("./dashboard-db-tasks").executeDashboardDbTask(name, args, app, keywords),
}));

jest.mock("../db/aso-keywords", () => ({
  getKeyword: jest.fn(() => null),
}));

jest.mock("../db/aso-apps", () => ({
  getCompetitorAppDocs: jest.fn(() => []),
  upsertCompetitorAppDocs: jest.fn(),
}));

jest.mock("../services/keywords/keyword-pipeline-service", () => ({
  keywordPipelineService: {
    normalizeKeywords: jest.fn((input: string[]) =>
      Array.from(new Set(input.map((item) => item.trim().toLowerCase()).filter(Boolean)))
    ),
    runPopularityStage: jest.fn(),
    enrichAndPersist: jest.fn(),
    persistBackgroundEnrichmentCrashFailures: jest.fn(),
    refreshOrder: jest.fn(),
    retryKeywordMetrics: jest.fn(),
    forceRefresh: jest.fn(),
    refreshStartup: jest.fn(async () => ({ items: [], failedKeywords: [] })),
  },
}));

jest.mock("../services/auth/aso-auth-service", () => ({
  asoAuthService: {
    reAuthenticate: jest.fn(async () => {}),
  },
}));

jest.mock("../services/keywords/aso-popularity-service", () => ({
  ...jest.requireActual<typeof import("../services/keywords/aso-popularity-service")>("../services/keywords/aso-popularity-service"),
  isAsoAuthReauthRequiredError: jest.fn(() => false),
}));

jest.mock("../services/telemetry/error-reporter", () => ({
  reportBugsnagError: jest.fn(),
}));

jest.mock("../services/keywords/aso-local-cache-service", () => ({
  getAsoAppDocsLocal: jest.fn(async () => []),
}));

jest.mock("../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  },
}));

function requestJson(params: {
  method: string;
  path: string;
  body?: unknown;
  disconnect?: AbortSignal;
}): Promise<{ statusCode: number; body: any }> {
  const handler = createServerRequestHandler();
  const payload = params.body ? JSON.stringify(params.body) : "";

  return new Promise((resolve) => {
    const req = new PassThrough() as any;
    req.method = params.method;
    req.url = params.path;
    req.headers = {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    };

    const res = new PassThrough() as any;
    const chunks: Buffer[] = [];
    let statusCode = 200;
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
      const raw = Buffer.concat(chunks).toString("utf8");
      resolve({
        statusCode,
        body: raw ? JSON.parse(raw) : null,
      });
    });
    if (params.disconnect) {
      res.on("close", () => resolve({ statusCode: 0, body: null }));
      params.disconnect.addEventListener("abort", () => res.destroy(), { once: true });
    }

    handler(req, res);

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

describe("dashboard keyword workflows and routes", () => {
  let directory: string;
  const previousPath = process.env.ASO_DB_PATH;
  const mockLogger = jest.mocked(logger);
  const mockFetchKeywordStage = jest.mocked(
    keywordPipelineService.runPopularityStage
  );
  const mockEnrichKeywords = jest.mocked(keywordPipelineService.enrichAndPersist);
  const mockPersistBackgroundEnrichmentCrashFailures = jest.mocked(
    keywordPipelineService.persistBackgroundEnrichmentCrashFailures
  );
  const mockRefreshOrder = jest.mocked(keywordPipelineService.refreshOrder);
  const mockRetryFailed = jest.mocked(keywordPipelineService.retryKeywordMetrics);
  const mockForceRefresh = jest.mocked(keywordPipelineService.forceRefresh);
  const createWorkflows = () => createKeywordWorkflows({
    reportError: jest.fn(),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    directory = mkdtempSync(join(tmpdir(), "aso-keyword-routes-"));
    process.env.ASO_DB_PATH = join(directory, "keywords.sqlite");
    upsertOwnedApps([{ id: "app-1", kind: "owned", name: "Original" }]);
    jest.mocked(isAsoAuthReauthRequiredError).mockReturnValue(false);
    mockFetchKeywordStage.mockResolvedValue({
      hits: [],
      pendingItems: [],
      orderRefreshKeywords: [],
      failedKeywords: [],
      filteredOut: [],
    });
    mockEnrichKeywords.mockResolvedValue({
      items: [],
      failedKeywords: [],
    });
    mockPersistBackgroundEnrichmentCrashFailures.mockResolvedValue(undefined);
    mockRefreshOrder.mockResolvedValue([]);
    mockRetryFailed.mockImplementation(async (_country, keywords) => ({
      retriedKeywords: new Set(keywords),
    }));
    mockForceRefresh.mockResolvedValue({
      items: [],
      failedKeywords: [],
      filteredOut: [],
    });
  });

  afterEach(() => {
    closeDbForTests();
    if (previousPath === undefined) delete process.env.ASO_DB_PATH;
    else process.env.ASO_DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });

  it.each([false, true])("rejects a keyword add after deletion (re-added: %s)", async (readded) => {
    let finishPopularity!: () => void;
    let started!: () => void;
    const popularityStarted = new Promise<void>((resolve) => { started = resolve; });
    mockFetchKeywordStage.mockImplementationOnce(() => new Promise((resolve) => {
      finishPopularity = () => resolve({
        hits: [], pendingItems: [], orderRefreshKeywords: [], failedKeywords: [], filteredOut: [],
      });
      started();
    }));

    const pending = requestJson({
      method: "POST",
      path: "/api/aso/keywords",
      body: { appId: "app-1", country: "US", keywords: ["term"] },
    });
    await popularityStarted;
    deleteOwnedAppById("app-1");
    if (readded) upsertOwnedApps([{ id: "app-1", kind: "owned", name: "Replacement" }]);
    finishPopularity();

    const response = await pending;
    expect(response.statusCode).toBe(409);
    expect(response.body.errorCode).toBe("APP_CHANGED");
    expect(listByApp("app-1")).toEqual([]);
  });

  it("rejects an auth retry submitted with the deleted app's identity", async () => {
    const response = await requestJson({
      method: "POST",
      path: "/api/aso/keywords",
      body: { appId: "app-1", instanceId: "deleted", country: "US", keywords: ["term"] },
    });
    expect(response.statusCode).toBe(409);
    expect(response.body.errorCode).toBe("APP_CHANGED");
    expect(mockFetchKeywordStage).not.toHaveBeenCalled();
  });

  it("cancels a pending add for the deleted keyword and lets an unrelated note save commit", async () => {
    upsertOwnedApps([{ id: "app-2", kind: "owned", name: "Other app" }]);
    createAppKeywords("app-2", ["another"]);
    let release!: (result: Awaited<ReturnType<typeof keywordPipelineService.runPopularityStage>>) => void;
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    mockFetchKeywordStage.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve;
      signalStarted();
    }));

    const original = requestJson({
      method: "POST", path: "/api/aso/keywords",
      body: { appId: "app-1", country: "US", keywords: [" Term ", "retained"] },
    });
    await started;
    const duplicate = await requestJson({
      method: "POST", path: "/api/aso/keywords",
      body: { appId: "app-1", country: "US", keywords: ["TERM"] },
    });
    expect(duplicate.body.errorCode).toBe("KEYWORD_BUSY");
    const edited = await requestJson({
      method: "PATCH", path: "/api/aso/keywords/notes",
      body: { appId: "app-2", country: "US", keyword: "another", notes: "independent edit" },
    });
    expect(edited.statusCode).toBe(200);
    expect(listByApp("app-2")).toMatchObject([{ keyword: "another", notes: "independent edit" }]);

    const deleted = await requestJson({
      method: "DELETE", path: "/api/aso/keywords",
      body: { appId: "app-1", country: "US", keywords: [" term "] },
    });
    expect(deleted.body.data).toEqual({ removedCount: 0 });

    release({
      hits: [], pendingItems: [{ keyword: "term", popularity: 40 }, { keyword: "retained", popularity: 35 }],
      orderRefreshKeywords: [], failedKeywords: [], filteredOut: [],
    });
    const response = await original;
    expect(response.body.data).toEqual({ cachedCount: 0, pendingCount: 1, failedCount: 0, skippedCount: 1 });
    expect(listByApp("app-1").map(({ keyword }) => keyword)).toEqual(["retained"]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockEnrichKeywords).toHaveBeenCalledWith("US", [{ keyword: "retained", popularity: 35 }]);
  });

  it("preserves a deletion made while a pending add is waiting for reauthentication", async () => {
    jest.mocked(isAsoAuthReauthRequiredError).mockReturnValueOnce(true);
    mockFetchKeywordStage.mockRejectedValueOnce(new Error("fixture auth required"));
    const body = { appId: "app-1", country: "US", keywords: ["term"] };
    const initial = await requestJson({ method: "POST", path: "/api/aso/keywords", body });
    expect(initial.statusCode).toBe(401);
    expect(initial.body.removalIds).toEqual({ term: null });

    await requestJson({ method: "DELETE", path: "/api/aso/keywords", body });
    const resumed = await requestJson({
      method: "POST", path: "/api/aso/keywords", body: { ...body, removalIds: initial.body.removalIds },
    });
    expect(resumed.body.data).toEqual({ cachedCount: 0, pendingCount: 0, failedCount: 0, skippedCount: 1 });
    expect(mockFetchKeywordStage).toHaveBeenCalledTimes(1);
    expect(listByApp("app-1")).toEqual([]);
  });

  it("resumes only the original failed associations and consumes the retry ID once", async () => {
    const workflows = createWorkflows();
    const failure = (keyword: string) => ({
      keyword, stage: "popularity" as const, reasonCode: "FIXTURE", message: "Fixture failure",
      retryable: true, attempts: 1,
    });
    createAppKeywords("app-1", ["retained", "replaced", "already recovered"]);
    upsertKeywordFailures("US", [failure("retained"), failure("replaced"), failure("already recovered")]);
    jest.mocked(isAsoAuthReauthRequiredError).mockReturnValueOnce(true);
    mockRetryFailed.mockRejectedValueOnce(new Error("fixture auth required"));
    const input = { appId: "app-1", country: "US" };
    const initial = await workflows.retryFailed(input);
    expect(initial).toMatchObject({ ok: false, code: "AUTH_REQUIRED" });
    if (initial.ok || initial.code !== "AUTH_REQUIRED") throw new Error("Expected an auth retry");
    const { retryResumeId } = initial;
    expect(retryResumeId).toEqual(expect.any(String));

    await workflows.remove({ ...input, keywords: ["replaced"] });
    deleteKeywordFailures("US", ["already recovered"]);
    createAppKeywords("app-1", ["replaced", "new failure"]);
    upsertKeywordFailures("US", [failure("new failure")]);
    mockRetryFailed.mockImplementationOnce(async (_country, keywords) => {
      deleteKeywordFailures("US", keywords);
      return { retriedKeywords: new Set(keywords) };
    });
    const resume = () => workflows.retryFailed({ ...input, retryResumeId });
    expect(await resume()).toEqual({
      ok: true,
      data: { retriedCount: 1, succeededCount: 1, failedCount: 0, skippedCount: 2 },
    });
    expect(mockRetryFailed).toHaveBeenLastCalledWith("US", ["retained"]);
    expect(await resume()).toMatchObject({ ok: false, code: "RETRY_CHANGED" });
    expect(mockRetryFailed).toHaveBeenCalledTimes(2);
  });

  it("reports a deleted association as skipped when a retry finishes", async () => {
    createAppKeywords("app-1", ["term"]);
    upsertKeywordFailures("US", [{
      keyword: "term", stage: "popularity", reasonCode: "FIXTURE", message: "Fixture failure", retryable: true, attempts: 1,
    }]);
    let release!: () => void;
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    mockRetryFailed.mockImplementationOnce((_country, keywords) => new Promise((resolve) => {
      release = () => resolve({ retriedKeywords: new Set(keywords) });
      signalStarted();
    }));
    const body = { appId: "app-1", country: "US" };
    const pending = requestJson({ method: "POST", path: "/api/aso/keywords/retry-failed", body });
    await started;
    const duplicate = await requestJson({ method: "POST", path: "/api/aso/keywords/retry-failed", body });
    expect(duplicate.body.errorCode).toBe("KEYWORD_BUSY");
    const deleted = await requestJson({
      method: "DELETE", path: "/api/aso/keywords", body: { ...body, keywords: ["term"] },
    });
    expect(deleted.body.data).toEqual({ removedCount: 1 });
    release();
    const response = await pending;
    expect(response.body.data).toEqual({ retriedCount: 0, succeededCount: 0, failedCount: 0, skippedCount: 1 });
    expect(mockRetryFailed).toHaveBeenCalledTimes(1);
    expect(listByApp("app-1")).toEqual([]);
  });

  it("rejects over-limit keyword requests before association lookup and stage calls", async () => {
    const response = await requestJson({
      method: "POST",
      path: "/api/aso/keywords",
      body: {
        appId: "app-1",
        country: "US",
        keywords: Array.from({ length: 300 }, (_, index) => `kw-${index}`),
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({
      success: false,
      errorCode: "INVALID_REQUEST",
      error: "A maximum of 100 keywords is supported per request.",
    });
    expect(mockFetchKeywordStage).not.toHaveBeenCalled();
    expect(listByApp("app-1")).toEqual([]);
  });

  it("reports Apple Search Ads unavailability while keeping failed adds available for retry", async () => {
    mockFetchKeywordStage.mockResolvedValue({
      hits: [],
      pendingItems: [],
      orderRefreshKeywords: [],
      filteredOut: [],
      failedKeywords: [{
        keyword: "term",
        stage: "popularity",
        reasonCode: "UPSTREAM_ERROR",
        message: "Popularity API request failed with status 503.",
        statusCode: 503,
        retryable: true,
        attempts: 2,
      }],
    });

    const response = await requestJson({
      method: "POST",
      path: "/api/aso/keywords",
      body: { appId: "app-1", country: "US", keywords: ["term"] },
    });

    expect(response.statusCode).toBe(201);
    expect(response.body.data).toMatchObject({ failedCount: 1, searchAdsUnavailable: true });
    expect(listByApp("app-1").map(({ keyword }) => keyword)).toEqual(["term"]);
  });

  it("schedules order refresh when stage returns order-only misses", async () => {
    mockFetchKeywordStage.mockResolvedValue({
      hits: [],
      pendingItems: [],
      orderRefreshKeywords: ["order-stale"],
      failedKeywords: [],
      filteredOut: [],
    });

    const response = await requestJson({
      method: "POST",
      path: "/api/aso/keywords",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["Order-Stale"],
      },
    });

    expect(response.statusCode).toBe(201);
    expect(response.body).toEqual({
      success: true,
      data: {
        cachedCount: 0,
        pendingCount: 1,
        failedCount: 0,
      },
    });
    expect(listByApp("app-1").map(({ keyword }) => keyword)).toEqual(["order-stale"]);
    expect(mockRefreshOrder).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRefreshOrder).toHaveBeenCalledWith("US", ["order-stale"]);
    expect(mockEnrichKeywords).not.toHaveBeenCalled();
    expect(mockLogger.debug).toHaveBeenCalledWith(
      "[aso-dashboard] request",
      expect.objectContaining({
        method: "POST",
        path: "/api/aso/keywords",
      })
    );
  });

  it("keeps the table polling for a newly associated cached keyword until enrichment settles", async () => {
    const { upsertKeywords } = jest.requireActual<typeof import("../db/aso-keywords")>("../db/aso-keywords");
    upsertKeywords("US", [{
      keyword: "shared", popularity: 40, difficultyScore: 24, minDifficultyScore: 12,
      appCount: 30, keywordMatch: "none", orderedAppIds: [],
      orderExpiresAt: "2000-01-01T00:00:00.000Z", popularityExpiresAt: "2000-01-01T00:00:00.000Z",
    }]);
    mockFetchKeywordStage.mockResolvedValueOnce({
      hits: [], pendingItems: [{ keyword: "shared", popularity: 50 }],
      orderRefreshKeywords: [], failedKeywords: [], filteredOut: [],
    });
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    mockEnrichKeywords.mockImplementationOnce(async () => {
      await waiting;
      return { items: [], failedKeywords: [] };
    });
    const page = async (country: string) => (await requestJson({
      method: "GET", path: `/api/aso/keywords?appId=app-1&country=${country}&view=table`,
    })).body.data;
    try {
      await requestJson({
        method: "POST", path: "/api/aso/keywords",
        body: { appId: "app-1", country: "US", keywords: ["shared"] },
      });
      expect(await page("US")).toMatchObject({
        items: [{ difficultyScore: 24 }], pendingCount: 0, hasPendingAdd: true,
      });
      expect((await page("CA")).hasPendingAdd).toBeFalsy();
    } finally {
      finish();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect((await page("US")).hasPendingAdd).toBeFalsy();
  });

  it("marks pending enrichment items as failed when background enrichment throws", async () => {
    const enrichmentError = new Error("rate limit");
    mockFetchKeywordStage.mockResolvedValue({
      hits: [],
      pendingItems: [{ keyword: "stuck", popularity: 42 }],
      orderRefreshKeywords: [],
      failedKeywords: [],
      filteredOut: [],
    });
    mockEnrichKeywords.mockRejectedValue(enrichmentError);

    const response = await requestJson({
      method: "POST",
      path: "/api/aso/keywords",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["stuck"],
      },
    });

    expect(response.statusCode).toBe(201);
    expect(response.body).toEqual({
      success: true,
      data: {
        cachedCount: 0,
        pendingCount: 1,
        failedCount: 0,
      },
    });

    await new Promise((resolve) => setImmediate(resolve));

    expect(mockPersistBackgroundEnrichmentCrashFailures).toHaveBeenCalledWith(
      "US",
      [{ keyword: "stuck", popularity: 42 }],
      enrichmentError
    );
  });

  it("holds the accepted add's claim until its enrichment failure is persisted", async () => {
    const workflows = createWorkflows();
    const input = { appId: "app-1", country: "US", keywords: ["term"] };
    const pendingItem = { keyword: "term", popularity: 42 };
    const enrichmentError = new Error("enrichment failed");
    mockFetchKeywordStage.mockResolvedValueOnce({
      hits: [], pendingItems: [pendingItem], orderRefreshKeywords: [], failedKeywords: [], filteredOut: [],
    });
    mockEnrichKeywords.mockRejectedValueOnce(enrichmentError);
    let finishPersistence!: () => void;
    const pendingPersistence = new Promise<void>((resolve) => { finishPersistence = resolve; });
    let startPersistence!: () => void;
    const persistenceStarted = new Promise<void>((resolve) => { startPersistence = resolve; });
    mockPersistBackgroundEnrichmentCrashFailures.mockImplementationOnce(() => {
      startPersistence();
      return pendingPersistence;
    });

    const accepted = await workflows.add(input);
    try {
      expect(accepted).toMatchObject({ ok: true, data: { cachedCount: 0, pendingCount: 1, failedCount: 0 } });
      expect(listByApp("app-1", "US")).toHaveLength(1);
      await persistenceStarted;
      await expect(workflows.forceRefresh(input)).rejects.toMatchObject({ code: "KEYWORD_BUSY" });
      expect(mockPersistBackgroundEnrichmentCrashFailures).toHaveBeenCalledWith("US", [pendingItem], enrichmentError);
    } finally {
      finishPersistence();
      await accepted.backgroundDone;
    }
    await expect(workflows.forceRefresh(input)).resolves.toMatchObject({ ok: true });
  });

  it("retries failed keywords for selected app", async () => {
    createAppKeywords("app-1", ["failed term"]);
    upsertKeywordFailures("US", [{
      keyword: "failed term", stage: "popularity", reasonCode: "FIXTURE", message: "Fixture failure", retryable: true, attempts: 1,
    }]);
    mockRetryFailed.mockImplementationOnce(async (_country, keywords) => {
      deleteKeywordFailures("US", ["failed term"]);
      return { retriedKeywords: new Set(keywords) };
    });

    const response = await requestJson({
      method: "POST",
      path: "/api/aso/keywords/retry-failed",
      body: {
        appId: "app-1",
        country: "US",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      success: true,
      data: {
        retriedCount: 1,
        succeededCount: 1,
        failedCount: 0,
      },
    });
    expect(mockRetryFailed).toHaveBeenCalledWith("US", ["failed term"], { authRecovery: expect.any(Object) });
  });

  it("allows a cached add and non-popularity retry during an active sign-in", async () => {
    const auth = jest.mocked(asoAuthService.reAuthenticate);
    let finish!: (header: string) => void;
    auth.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    createAppKeywords("app-1", ["order retry"], "US");
    mockFetchKeywordStage.mockResolvedValueOnce({
      hits: [{ keyword: "cached term" } as any],
      pendingItems: [], orderRefreshKeywords: [], failedKeywords: [], filteredOut: [],
    });
    upsertKeywordFailures("US", [{
      keyword: "order retry", stage: "order", reasonCode: "UPSTREAM_ERROR", message: "fixture",
      statusCode: 503, attempts: 1, retryable: true,
    }]);
    const post = (path: string, body?: unknown) => requestJson({ method: "POST", path, body });
    const app = { appId: "app-1", country: "US" };
    await post("/api/aso/auth/start");
    try {
      const added = await post("/api/aso/keywords", { ...app, keywords: ["cached term"] });
      expect(added.statusCode).toBe(201);
      expect(added.body.data.cachedCount).toBe(1);
      expect(listByApp("app-1", "US")).toEqual(expect.arrayContaining([expect.objectContaining({ keyword: "cached term" })]));
      const retried = await post("/api/aso/keywords/retry-failed", app);
      expect(retried.statusCode).toBe(200);
      expect(mockRetryFailed).toHaveBeenCalledWith("US", ["order retry"], { authRecovery: expect.any(Object) });
      expect(auth).toHaveBeenCalledTimes(1);
    } finally {
      finish("signed in");
    }
  });

  it("shares sign-in across captured actions and returns the same result to both tabs", async () => {
    const prompt = { kind: "verification_code" as const, title: "Verification", message: "Enter your code", digits: 6 };
    const auth = jest.mocked(asoAuthService.reAuthenticate);
    auth.mockImplementationOnce(async (options) => {
      await options?.promptHandler?.prompt(prompt);
      return "signed in";
    });
    mockFetchKeywordStage.mockImplementationOnce(async (_country, _keywords, options) => {
      await options!.authRecovery!.signIn();
      return { hits: [], pendingItems: [], orderRefreshKeywords: [], failedKeywords: [], filteredOut: [] };
    });
    mockForceRefresh.mockImplementationOnce(async (_country, _keywords, options) => {
      await options!.authRecovery!.activeSignIn!();
      throw new AsoAuthReauthRequiredError("Rejected after sign-in", true);
    });
    jest.mocked(isAsoAuthReauthRequiredError).mockImplementation((error) => error instanceof AsoAuthReauthRequiredError);
    upsertOwnedApps([{ id: "app-2", kind: "owned", name: "Second" }]);
    createAppKeywords("app-2", ["force target"], "US");

    const addPath = "/api/aso/keywords";
    const forcePath = "/api/aso/keywords/force-refresh";
    const post = (path: string, body: unknown) => requestJson({ method: "POST", path, body });
    const add = await post(addPath, { appId: "app-1", country: "US", keywords: ["add target"] });
    const force = await post(forcePath, { appId: "app-2", country: "US", keywords: ["force target"] });
    expect(add.body).toMatchObject({ errorCode: "AUTH_IN_PROGRESS", actionResumeId: expect.any(String) });
    expect(force.body).toMatchObject({ errorCode: "AUTH_IN_PROGRESS", operationId: add.body.operationId });
    const resumeAdd = { actionResumeId: add.body.actionResumeId };
    const resumeForce = { actionResumeId: force.body.actionResumeId };
    expect((await post(addPath, resumeAdd)).body.errorCode).toBe("AUTH_IN_PROGRESS");
    expect(auth).toHaveBeenCalledTimes(1);
    expect(auth).toHaveBeenCalledWith(expect.objectContaining({ skipSavedSession: true }));

    deleteOwnedAppById("app-1");
    upsertOwnedApps([{ id: "app-1", kind: "owned", name: "Replacement" }]);
    const state = await requestJson({ method: "GET", path: "/api/aso/auth/status" });
    const answer = { kind: prompt.kind, promptId: state.body.data.pendingPrompt.id, code: "123456" };
    expect((await post("/api/aso/auth/respond", answer)).statusCode).toBe(202);
    expect((await post("/api/aso/auth/respond", answer)).body.errorCode).toBe("PROMPT_CHANGED");
    const results = await Promise.all([post(addPath, resumeAdd), post(addPath, resumeAdd)]);
    expect(results.map(({ body }) => body.errorCode)).toEqual(["APP_CHANGED", "APP_CHANGED"]);
    expect(listByApp("app-1", "US")).toEqual([]);
    expect(mockFetchKeywordStage).toHaveBeenCalledTimes(1);
    expect((await post(forcePath, resumeForce)).body.errorCode).toBe("AUTH_RECOVERY_FAILED");
    expect((await post(forcePath, { appId: "app-2", country: "US", keywords: ["force target"] })).statusCode).toBe(200);
    expect(mockForceRefresh).toHaveBeenCalledTimes(2);
    expect(auth).toHaveBeenCalledTimes(1);
  });

  it("follows a second sign-in and recovers a disconnected Force Refresh response", async () => {
    const prompt = { kind: "verification_code" as const, title: "Verification", message: "Enter your code", digits: 6 };
    let finishRenewal!: () => void;
    const renewal = new Promise<void>((resolve) => { finishRenewal = resolve; });
    const auth = jest.mocked(asoAuthService.reAuthenticate);
    auth.mockImplementationOnce(async (options) => {
      await renewal;
      options?.onSavedSessionReused?.();
      return "renewed";
    }).mockImplementationOnce(async (options) => {
      await options?.promptHandler?.prompt(prompt);
      return "signed in";
    });

    let announceRenewed!: () => void;
    const renewed = new Promise<void>((resolve) => { announceRenewed = resolve; });
    let startCredentials!: () => void;
    const credentials = new Promise<void>((resolve) => { startCredentials = resolve; });
    let announceEnrichment!: () => void;
    const enriching = new Promise<void>((resolve) => { announceEnrichment = resolve; });
    let finishEnrichment!: () => void;
    const enrichment = new Promise<void>((resolve) => { finishEnrichment = resolve; });
    mockForceRefresh.mockImplementationOnce(async (_country, _keywords, options) => {
      const recovery = options!.authRecovery!;
      expect(await recovery.activeSignIn?.()).toBe("saved-session");
      announceRenewed();
      await credentials;
      await recovery.signIn();
      announceEnrichment();
      await enrichment;
      return { items: [], failedKeywords: [], filteredOut: [] };
    });

    createAppKeywords("app-1", ["force target"], "US");
    const path = "/api/aso/keywords/force-refresh";
    const post = (path: string, body: unknown) => requestJson({ method: "POST", path, body });
    await post("/api/aso/auth/start", {});
    const action = await post(path, { appId: "app-1", country: "US", keywords: ["force target"] });
    expect(action.body.errorCode).toBe("AUTH_IN_PROGRESS");
    const body = { actionResumeId: action.body.actionResumeId };

    try {
      finishRenewal();
      await renewed;
      const resume = post(path, body);
      await new Promise<void>((resolve) => setImmediate(resolve));
      startCredentials();
      const second = await resume;
      expect(second.body).toMatchObject({ ...body, errorCode: "AUTH_IN_PROGRESS" });
      expect(second.body.operationId).not.toBe(action.body.operationId);
      const state = (await requestJson({ method: "GET", path: "/api/aso/auth/status" })).body.data;
      expect(state.operationId).toBe(second.body.operationId);
      await post("/api/aso/auth/respond", { kind: prompt.kind, promptId: state.pendingPrompt.id, code: "123456" });
      await enriching;

      const disconnected = new AbortController();
      const original = requestJson({ method: "POST", path, body, disconnect: disconnected.signal });
      await new Promise<void>((resolve) => setImmediate(resolve));
      disconnected.abort();
      expect((await original).statusCode).toBe(0);
      const reloaded = post(path, body);
      finishEnrichment();
      const result = await reloaded;
      expect(result).toMatchObject({
        statusCode: 200,
        body: { success: true, data: { requestedCount: 1, scope: { appId: "app-1", country: "US" } } },
      });
      expect(await post(path, body)).toEqual(result);
      expect(mockForceRefresh).toHaveBeenCalledTimes(1);
      expect(auth).toHaveBeenCalledTimes(2);
      expect(auth).toHaveBeenLastCalledWith(expect.objectContaining({ skipSavedSession: true }));
    } finally {
      startCredentials();
      finishEnrichment();
    }
  });

  it.each(["success", "failure"] as const)("releases the force-refresh slot after %s", async (outcome) => {
    createAppKeywords("app-1", ["first"]);
    upsertKeywordFailures("US", [{
      keyword: "first", stage: "popularity", reasonCode: "FIXTURE", message: "Fixture failure", retryable: true, attempts: 1,
    }]);
    upsertOwnedApps([{ id: "app-2", kind: "owned", name: "Other app" }]);
    createAppKeywords("app-2", ["second"], "CA");
    let finish!: () => void;
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    mockForceRefresh.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "failure") reject(new Error("Network unavailable"));
        else resolve({
          items: [], filteredOut: [],
          failedKeywords: [{
            keyword: "first", stage: "popularity", reasonCode: "FIXTURE",
            message: "Fixture failure", retryable: true, attempts: 1,
          }],
        });
      };
      signalStarted();
    }));
    const refresh = (appId: string, country: string, keywords: string[]) => requestJson({
      method: "POST", path: "/api/aso/keywords/force-refresh", body: { appId, country, keywords },
    });

    const first = refresh("app-1", "US", ["first"]);
    await started;
    try {
      const second = await refresh("app-2", "CA", ["second"]);
      expect(second.statusCode).toBe(409);
      expect(second.body.errorCode).toBe("FORCE_REFRESH_BUSY");
      expect(mockForceRefresh).toHaveBeenCalledTimes(1);

      const retry = await requestJson({
        method: "POST",
        path: "/api/aso/keywords/retry-failed",
        body: { appId: "app-1", country: "US" },
      });
      expect(retry.statusCode).toBe(409);
      expect(retry.body.errorCode).toBe("KEYWORD_BUSY");
      expect(mockRetryFailed).not.toHaveBeenCalled();
    } finally {
      finish();
    }
    const completed = await first;
    if (outcome === "success") {
      expect(completed.body.data).toEqual({ requestedCount: 1, succeededCount: 0, failedCount: 1 });
    } else {
      expect(completed.body.errorCode).toBe("NETWORK_ERROR");
    }
    expect((await refresh("app-2", "CA", ["second"])).statusCode).toBe(200);
  });

  it("force refreshes through the cache-bypassing pipeline and skips replaced associations", async () => {
    const keywords = ["fresh term", "replaced term"];
    createAppKeywords("app-1", keywords);
    const associationIds = Object.fromEntries(readKeywordTargets("app-1", "US", keywords)
      .map(({ keyword, associationId }) => [keyword, associationId]));
    deleteAppKeywords("app-1", ["replaced term"]);
    createAppKeywords("app-1", ["replaced term"]);
    expect(readKeywordTargets("app-1", "US", ["replaced term"])[0].associationId)
      .not.toBe(associationIds["replaced term"]);
    mockForceRefresh.mockResolvedValue({
      items: [
        {
          keyword: "fresh term",
          normalizedKeyword: "fresh term",
          country: "US",
          popularity: 55,
          difficultyScore: 42,
          minDifficultyScore: 30,
          isBrandKeyword: false,
          appCount: 100,
          keywordMatch: "none",
          orderedAppIds: [],
          orderExpiresAt: "2099-01-01T00:00:00.000Z",
          popularityExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      ],
      failedKeywords: [],
      filteredOut: [],
    });

    const response = await requestJson({
      method: "POST",
      path: "/api/aso/keywords/force-refresh",
      body: {
        appId: "app-1",
        country: "US",
        keywords: ["Fresh Term", "Replaced Term"],
        associationIds,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      success: true,
      data: {
        requestedCount: 2,
        succeededCount: 1,
        failedCount: 0,
        skippedCount: 1,
      },
    });
    expect(mockForceRefresh).toHaveBeenCalledWith("US", ["fresh term"], {
      authRecovery: expect.any(Object),
    });
  });

  it("counts only matching associations when force refresh finishes", async () => {
    const workflows = createWorkflows();
    const input = { appId: "app-1", country: "US", keywords: ["retained", "replaced"] };
    createAppKeywords(input.appId, input.keywords);
    mockForceRefresh.mockImplementationOnce(async (_country, keywords) => {
      deleteAppKeywords(input.appId, ["replaced"]);
      createAppKeywords(input.appId, ["replaced"]);
      return {
        items: [],
        filteredOut: [],
        failedKeywords: keywords.map((keyword) => ({
          keyword, stage: "popularity", reasonCode: "FIXTURE", message: "Fixture failure", retryable: true, attempts: 1,
        })),
      };
    });

    expect(await workflows.forceRefresh(input)).toEqual({
      ok: true,
      data: { requestedCount: 2, succeededCount: 0, failedCount: 1, skippedCount: 1 },
    });
  });

  it("reports the original combined force-refresh exception while returning a user-safe batch error", async () => {
    const keywords = ["shared"];
    upsertOwnedApps([{ id: "app-2", kind: "owned", name: "Second" }]);
    const selections = ["app-1", "app-2"].map((appId) => {
      createAppKeywords(appId, keywords, "US");
      return { appId, country: "US", keywords };
    });
    const error = Object.assign(new Error("Could not persist the refreshed keyword"), { code: "SQLITE_IOERR" });
    mockForceRefresh.mockRejectedValueOnce(error);

    expect(await requestJson({
      method: "POST", path: "/api/aso/keywords/force-refresh", body: { selections },
    })).toMatchObject({ statusCode: 200, body: { success: true, data: {
      requestedCount: 1, succeededCount: 0, failedCount: 1,
      batchError: { errorCode: "INTERNAL_ERROR", message: "Failed to force refresh keywords" },
    } } });
    expect(reportBugsnagError).toHaveBeenCalledTimes(1);
    expect(reportBugsnagError).toHaveBeenCalledWith(error, expect.objectContaining({
      surface: "aso-dashboard-server", operation: "POST /api/aso/keywords/force-refresh",
      phase: "force-refresh-batch", country: "US", keywordCount: 1,
    }));
  });

  it("keeps expected combined force-refresh reauthentication failures out of Bugsnag reporting", async () => {
    const keywords = ["shared"];
    createAppKeywords("app-1", keywords, "US");
    jest.mocked(isAsoAuthReauthRequiredError).mockReturnValue(true);
    mockForceRefresh.mockRejectedValueOnce(new AsoAuthReauthRequiredError("Sign-in was rejected", true));

    expect(await requestJson({
      method: "POST", path: "/api/aso/keywords/force-refresh",
      body: { selections: [{ appId: "app-1", country: "US", keywords }] },
    })).toMatchObject({ statusCode: 200, body: { success: true, data: {
      requestedCount: 1, succeededCount: 0, failedCount: 1,
      batchError: { errorCode: "AUTH_RECOVERY_FAILED" },
    } } });
    expect(reportBugsnagError).not.toHaveBeenCalled();
  });

  it("force refreshes a combined selection in bounded batches, deduplicating across apps and skipping replaced rows", async () => {
    const country = "US";
    const first = ["shared", ...Array.from({ length: 99 }, (_, index) => `first ${index}`)];
    const second = ["shared", ...Array.from({ length: 131 }, (_, index) => `second ${index}`)];
    const replaced = second[second.length - 1];
    upsertOwnedApps([{ id: "app-2", kind: "owned", name: "Second" }]);
    const selections = ([["app-1", first], ["app-2", second]] as const).map(([appId, keywords]) => {
      createAppKeywords(appId, keywords, country);
      const associationIds = Object.fromEntries(readKeywordTargets(appId, country, keywords)
        .map(({ keyword, associationId }) => [keyword, associationId]));
      return { appId, country, keywords, associationIds };
    });

    let releaseFirst!: () => void;
    let startFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => { startFirst = resolve; });
    const firstCanFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
    mockForceRefresh.mockImplementation(async (storefront, keywords) => {
      if (keywords.includes("shared")) {
        startFirst();
        await firstCanFinish;
      }
      return {
        items: keywords.map((keyword) => ({
          keyword, country: storefront, popularity: 55, difficultyScore: 42, minDifficultyScore: 30,
          isBrandKeyword: false, appCount: 100, keywordMatch: "none", orderedAppIds: [],
          orderExpiresAt: "2099-01-01T00:00:00.000Z", popularityExpiresAt: "2099-01-01T00:00:00.000Z",
        })),
        failedKeywords: [], filteredOut: [],
      };
    });
    const result = requestJson({ method: "POST", path: "/api/aso/keywords/force-refresh", body: { selections } });
    await firstStarted;
    try {
      expect(mockForceRefresh).toHaveBeenCalledTimes(1);
      deleteAppKeywords("app-2", [replaced], country);
      createAppKeywords("app-2", [replaced], country);
    } finally {
      releaseFirst();
    }
    expect(await result).toMatchObject({
      statusCode: 200, body: { data: { requestedCount: 231, succeededCount: 230, failedCount: 0, skippedCount: 1 } },
    });
    const requests = mockForceRefresh.mock.calls;
    expect(requests.map(([, keywords]) => keywords.length)).toEqual([100, 100, 30]);
    expect(requests.flatMap(([, keywords]) => keywords)).toEqual([...first, ...second.slice(1, -1)]);
    expect(new Set(requests.map(([, , options]) => options?.authRecovery)).size).toBe(1);
  });
});
