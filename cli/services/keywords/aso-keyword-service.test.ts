import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { jest } from "@jest/globals";
import { getKeyword, upsertKeywords } from "../../db/aso-keywords";
import {
  listKeywordFailures,
  listKeywordFailuresForApp,
  upsertKeywordFailures,
} from "../../db/aso-keyword-failures";
import {
  createAppKeyword,
  createAppKeywords,
  listByApp,
} from "../../db/app-keywords";
import { listAppKeywordPositionHistory } from "../../db/app-keyword-position-history";
import { closeDbForTests } from "../../db/store";
import { getErrorBugsnagMetadata } from "../telemetry/bugsnag-metadata";
import { computePopularityExpiryIso } from "../../shared/aso-keyword-utils";
import * as asoEnrichmentService from "../cache-api/services/aso-enrichment-service";
import {
  refreshAsoKeywordOrderLocal,
  lookupAsoCacheLocal,
  enrichAsoKeywordsLocal,
} from "./aso-local-cache-service";
import { asoPopularityService } from "./aso-popularity-service";
import { AppleRetryCooldownError } from "../runtime/apple-retry-cooldown";
import {
  AllKeywordsFailedError,
  keywordPipelineService,
} from "./keyword-pipeline-service";

jest.mock("./aso-local-cache-service", () => ({
  lookupAsoCacheLocal: jest.fn(async () => ({ hits: [], misses: [] })),
  enrichAsoKeywordsLocal: jest.fn(async () => ({
    items: [],
    failedKeywords: [],
  })),
  refreshAsoKeywordOrderLocal: jest.fn(),
}));

jest.mock("./aso-popularity-service", () => ({
  asoPopularityService: {
    fetchKeywordPopularities: jest.fn(async () => ({})),
    fetchKeywordPopularitiesWithFailures: jest.fn(async () => ({
      popularities: {},
      failedKeywords: [],
    })),
  },
  summarizeFailedPopularityKeywords: jest.fn(() => null),
}));

const TEST_DB_PATH = path.join(
  os.tmpdir(),
  `aso-keyword-service-${process.pid}-${Date.now()}.sqlite`
);

const staleRankedKeyword: Parameters<typeof upsertKeywords>[1][number] = {
  keyword: "ranked",
  popularity: 50,
  difficultyScore: 24,
  minDifficultyScore: 10,
  appCount: 150,
  keywordMatch: "titleExactPhrase",
  orderedAppIds: ["app-2", "app-1"],
  orderExpiresAt: "2000-01-01T00:00:00.000Z",
  popularityExpiresAt: "2099-01-01T00:00:00.000Z",
};

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function cleanDbFiles(): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
}

describe("keyword-pipeline-service", () => {
  const mockRefreshAsoKeywordOrderLocal = jest.mocked(
    refreshAsoKeywordOrderLocal
  );
  const mockLookupAsoCacheLocal = jest.mocked(lookupAsoCacheLocal);
  const mockEnrichAsoKeywordsLocal = jest.mocked(enrichAsoKeywordsLocal);
  const mockFetchKeywordPopularitiesWithFailures = jest.mocked(
    asoPopularityService.fetchKeywordPopularitiesWithFailures
  );

  beforeAll(() => {
    process.env.ASO_DB_PATH = TEST_DB_PATH;
  });

  beforeEach(() => {
    closeDbForTests();
    cleanDbFiles();
    jest.clearAllMocks();
    mockLookupAsoCacheLocal.mockResolvedValue({ hits: [], misses: [] });
    mockEnrichAsoKeywordsLocal.mockResolvedValue({
      items: [],
      failedKeywords: [],
    });
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: {},
      failedKeywords: [],
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(() => {
    closeDbForTests();
    cleanDbFiles();
    delete process.env.ASO_DB_PATH;
  });

  it("returns startup cooldowns for popularity, enrichment, and stale ranks without persisting them as failures", async () => {
    const retryAt = Date.now() + 60_000;
    const fresh = "2099-01-01T00:00:00.000Z";
    upsertKeywords("US", [
      {
        keyword: "order",
        popularity: 50,
        difficultyScore: 10,
        minDifficultyScore: 5,
        appCount: 2,
        keywordMatch: "titleExactPhrase",
        orderedAppIds: ["app-1", "app-2"],
        orderExpiresAt: "2000-01-01T00:00:00.000Z",
        popularityExpiresAt: fresh,
      },
      ...["enrich", "forbidden"].map((keyword) => ({
        keyword,
        popularity: 50,
        difficultyScore: null,
        minDifficultyScore: null,
        appCount: null,
        keywordMatch: null,
        orderedAppIds: [],
        orderExpiresAt: fresh,
        popularityExpiresAt: fresh,
      })),
    ]);
    mockLookupAsoCacheLocal.mockResolvedValue({
      hits: [],
      misses: ["order", "enrich", "popularity", "forbidden"],
    });
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: {},
      failedKeywords: [{
        keyword: "popularity",
        stage: "popularity",
        reasonCode: "RATE_LIMITED",
        message: "Apple asked to retry later.",
        statusCode: 429,
        retryable: true,
        attempts: 0,
        retryAt,
      }],
    });
    mockRefreshAsoKeywordOrderLocal.mockRejectedValueOnce(new AppleRetryCooldownError(429, retryAt));
    mockEnrichAsoKeywordsLocal.mockImplementation(async (_country, [{ keyword }]) => {
      if (keyword === "enrich") throw new AppleRetryCooldownError(503, retryAt);
      throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
    });

    const result = await keywordPipelineService.refreshStartup("US",
      ["order", "enrich", "popularity", "forbidden"].map((keyword) => ({ keyword, popularity: 50 }))
    );
    expect(result.items).toEqual([]);
    expect(result.failedKeywords).toEqual(expect.arrayContaining([
      expect.objectContaining({ keyword: "order", stage: "order", statusCode: 429, retryAt }),
      expect.objectContaining({ keyword: "enrich", statusCode: 503, retryAt }),
      expect.objectContaining({ keyword: "popularity", statusCode: 429, retryAt }),
      expect.objectContaining({ keyword: "forbidden", statusCode: 403 }),
    ]));
    expect(result.failedKeywords).toHaveLength(4);
    expect(mockRefreshAsoKeywordOrderLocal).toHaveBeenCalledWith("US", "order", { throwIfUnavailable: true });
    expect(listKeywordFailures("US")).toEqual([
      expect.objectContaining({ keyword: "forbidden", statusCode: 403 }),
    ]);
  });

  it("retries a saved rank failure without replacing cached difficulty or result count", async () => {
    upsertKeywords("US", [staleRankedKeyword]);
    createAppKeyword("app-1", "ranked", "US");
    mockLookupAsoCacheLocal.mockResolvedValue({ hits: [], misses: ["ranked"] });
    mockRefreshAsoKeywordOrderLocal
      .mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { statusCode: 503 }))
      .mockResolvedValueOnce({
        keyword: "ranked",
        normalizedKeyword: "ranked",
        appCount: null,
        orderedAppIds: ["app-1", "app-2"],
      });

    const startup = await keywordPipelineService.refreshStartup("US", [{ keyword: "ranked", popularity: 50 }]);
    expect(startup.failedKeywords).toEqual([
      expect.objectContaining({ keyword: "ranked", stage: "order", statusCode: 503 }),
    ]);
    expect(listKeywordFailuresForApp("app-1", "US")).toEqual([
      expect.objectContaining({ keyword: "ranked", stage: "order" }),
    ]);
    expect(getKeyword("US", "ranked")?.difficultyScore).toBe(24);

    await expect(keywordPipelineService.retryFailed("app-1", "US")).resolves.toEqual({
      retriedCount: 1, succeededCount: 1, failedCount: 0,
    });
    expect(getKeyword("US", "ranked")).toMatchObject({
      difficultyScore: 24, appCount: 150, orderedAppIds: ["app-1", "app-2"],
    });
    expect(listByApp("app-1", "US")[0]?.previousPosition).toBe(2);
    expect(mockFetchKeywordPopularitiesWithFailures).not.toHaveBeenCalled();
    expect(mockEnrichAsoKeywordsLocal).not.toHaveBeenCalled();
  });

  it.each(["startup", "CLI"])("preserves a popularity failure after a %s rank refresh", async (entry) => {
    upsertKeywords("US", [staleRankedKeyword]);
    createAppKeyword("app-1", "ranked", "US");
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValueOnce({
      popularities: {},
      failedKeywords: [{
        keyword: "ranked",
        stage: "popularity",
        reasonCode: "NETWORK_ERROR",
        message: "Search Ads unavailable.",
        retryable: true,
        attempts: 1,
      }],
    });
    await keywordPipelineService.forceRefresh("US", ["ranked"]);
    const failures = listKeywordFailuresForApp("app-1", "US");
    expect(failures).toEqual([expect.objectContaining({ stage: "popularity" })]);

    mockLookupAsoCacheLocal.mockResolvedValueOnce({ hits: [], misses: ["ranked"] });
    mockRefreshAsoKeywordOrderLocal.mockResolvedValueOnce({
      keyword: "ranked",
      normalizedKeyword: "ranked",
      appCount: 165,
      orderedAppIds: ["app-1", "app-2"],
    });
    const refreshed = entry === "startup"
      ? await keywordPipelineService.refreshStartup("US", [{ keyword: "ranked", popularity: 50 }])
      : await keywordPipelineService.run("US", ["ranked"]);
    expect(refreshed.items).toEqual([expect.objectContaining({ appCount: 165 })]);
    expect(listKeywordFailuresForApp("app-1", "US")).toEqual(failures);

    mockLookupAsoCacheLocal.mockResolvedValueOnce({ hits: refreshed.items, misses: [] });
    await keywordPipelineService.run("US", ["ranked"]);
    expect(listKeywordFailuresForApp("app-1", "US")).toEqual(failures);
    expect(mockFetchKeywordPopularitiesWithFailures).toHaveBeenCalledTimes(1);
  });

  it("keeps a manual rank retry failed until Apple supplies the deferred count", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-04-13T00:00:00.000Z"));
    const retryAt = Date.now() + 60_000;
    const order = {
      keyword: "ranked",
      normalizedKeyword: "ranked",
      orderedAppIds: ["app-1", "app-2"],
    };
    upsertKeywords("US", [staleRankedKeyword]);
    createAppKeyword("app-1", "ranked", "US");
    upsertKeywordFailures("US", [{
      keyword: "ranked",
      stage: "order",
      reasonCode: "ORDER_REFRESH_FAILED",
      message: "App Store ranks unavailable.",
      retryable: true,
      attempts: 1,
    }]);
    const failures = listKeywordFailuresForApp("app-1", "US");
    mockRefreshAsoKeywordOrderLocal
      .mockResolvedValueOnce({ ...order, appCount: null, retryCooldown: new AppleRetryCooldownError(429, retryAt) })
      .mockResolvedValueOnce({ ...order, appCount: 165 });

    await expect(keywordPipelineService.retryFailed("app-1", "US")).resolves.toEqual({
      retriedCount: 1, succeededCount: 0, failedCount: 1,
    });
    expect(getKeyword("US", "ranked")).toMatchObject({
      appCount: 150,
      difficultyScore: 24,
      orderedAppIds: order.orderedAppIds,
      orderExpiresAt: staleRankedKeyword.orderExpiresAt,
    });
    expect(listKeywordFailuresForApp("app-1", "US")).toEqual(failures);

    jest.setSystemTime(retryAt);
    await expect(keywordPipelineService.retryFailed("app-1", "US")).resolves.toEqual({
      retriedCount: 1, succeededCount: 1, failedCount: 0,
    });
    expect(getKeyword("US", "ranked")?.appCount).toBe(165);
    expect(Date.parse(getKeyword("US", "ranked")!.orderExpiresAt)).toBeGreaterThan(retryAt);
    expect(listKeywordFailuresForApp("app-1", "US")).toEqual([]);
  });

  it("caches partial startup ranks and retries the count after Apple's deadline", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-04-13T00:00:00.000Z"));
    const retryAt = Date.now() + 60_000;
    const items = [{ keyword: "ranked", popularity: 50 }];
    const order = {
      keyword: "ranked",
      normalizedKeyword: "ranked",
      orderedAppIds: ["app-1", "app-2"],
    };
    upsertKeywords("US", [staleRankedKeyword]);
    mockLookupAsoCacheLocal.mockResolvedValue({ hits: [], misses: ["ranked"] });
    mockRefreshAsoKeywordOrderLocal
      .mockResolvedValueOnce({ ...order, appCount: null, retryCooldown: new AppleRetryCooldownError(429, retryAt) })
      .mockResolvedValueOnce({ ...order, appCount: 165 });

    const deferred = await keywordPipelineService.refreshStartup("US", items);
    expect(deferred.items).toEqual([]);
    expect(deferred.failedKeywords).toEqual([
      expect.objectContaining({ keyword: "ranked", stage: "order", statusCode: 429, retryAt }),
    ]);
    expect(getKeyword("US", "ranked")).toMatchObject({
      appCount: 150,
      orderedAppIds: order.orderedAppIds,
      orderExpiresAt: staleRankedKeyword.orderExpiresAt,
    });
    expect(listKeywordFailures("US")).toEqual([]);

    jest.setSystemTime(retryAt);
    const retried = await keywordPipelineService.refreshStartup("US", items);
    expect(retried.failedKeywords).toEqual([]);
    expect(retried.items).toEqual([expect.objectContaining({ ...order, appCount: 165 })]);
    expect(Date.parse(getKeyword("US", "ranked")!.orderExpiresAt)).toBeGreaterThan(retryAt);
    expect(mockRefreshAsoKeywordOrderLocal).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer manual refresh when an in-flight startup rank request fails", async () => {
    upsertKeywords("US", [staleRankedKeyword]);
    createAppKeyword("app-1", "ranked", "US");
    mockLookupAsoCacheLocal.mockResolvedValue({ hits: [], misses: ["ranked"] });
    const started = createDeferred();
    const background = createDeferred<Awaited<ReturnType<typeof refreshAsoKeywordOrderLocal>>>();
    const manualOrder = {
      keyword: "ranked",
      normalizedKeyword: "ranked",
      appCount: 165,
      orderedAppIds: ["app-1", "app-2"],
    };
    mockRefreshAsoKeywordOrderLocal
      .mockImplementationOnce(() => {
        started.resolve();
        return background.promise;
      })
      .mockResolvedValueOnce(manualOrder);

    const pending = keywordPipelineService.refreshStartup("US", [{ keyword: "ranked", popularity: 50 }]);
    await started.promise;
    await expect(keywordPipelineService.refreshOrder("US", ["ranked"])).resolves.toEqual([
      expect.objectContaining(manualOrder),
    ]);
    background.reject(Object.assign(new Error("Unavailable"), { statusCode: 503 }));

    await expect(pending).resolves.toMatchObject({
      items: [expect.objectContaining(manualOrder)],
      failedKeywords: [],
    });
    expect(listKeywordFailuresForApp("app-1", "US")).toEqual([]);
    expect(getKeyword("US", "ranked")).toMatchObject(manualOrder);
  });

  it("updates previous positions from old order before order-only refresh upsert", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-04-13T00:00:00.000Z"));
    upsertKeywords("US", [
      {
        keyword: "ranked",
        popularity: 50,
        difficultyScore: 10,
        minDifficultyScore: 5,
        appCount: 2,
        keywordMatch: "titleExactPhrase",
        orderedAppIds: ["app-1", "app-2"],
        updatedAt: "2026-04-01T00:00:00.000Z",
        orderExpiresAt: "2000-01-01T00:00:00.000Z",
        popularityExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    ]);
    createAppKeyword("app-1", "ranked", "US");
    createAppKeyword("app-2", "ranked", "US");

    mockRefreshAsoKeywordOrderLocal.mockResolvedValue({
      keyword: "ranked",
      normalizedKeyword: "ranked",
      appCount: 2,
      orderedAppIds: ["app-2", "app-1"],
    });

    const refreshed = await keywordPipelineService.refreshOrder("US", [
      "ranked",
    ]);

    expect(refreshed).toHaveLength(1);
    expect(getKeyword("US", "ranked")?.orderedAppIds).toEqual([
      "app-2",
      "app-1",
    ]);
    expect(getKeyword("US", "ranked")?.updatedAt).toBe(
      "2026-04-13T00:00:00.000Z"
    );
    expect(getKeyword("US", "ranked")?.orderExpiresAt).toBe(
      "2026-04-14T00:00:00.000Z"
    );
    expect(listByApp("app-1", "US")[0]?.previousPosition).toBe(1);
    expect(listByApp("app-2", "US")[0]?.previousPosition).toBe(2);
    expect(listAppKeywordPositionHistory("app-1", "ranked", "US")).toEqual([
      {
        appId: "app-1",
        keyword: "ranked",
        country: "US",
        position: 2,
        capturedAt: "2026-04-13T00:00:00.000Z",
      },
    ]);
  });

  it("can preserve updatedAt during top-app order-only refresh", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-04-13T00:00:00.000Z"));
    upsertKeywords("US", [
      {
        keyword: "top apps ranked",
        popularity: 50,
        difficultyScore: 10,
        minDifficultyScore: 5,
        appCount: 2,
        keywordMatch: "titleExactPhrase",
        orderedAppIds: ["app-1", "app-2"],
        updatedAt: "2026-04-01T00:00:00.000Z",
        orderExpiresAt: "2000-01-01T00:00:00.000Z",
        popularityExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    ]);
    createAppKeyword("app-1", "top apps ranked", "US");

    mockRefreshAsoKeywordOrderLocal.mockResolvedValue({
      keyword: "top apps ranked",
      normalizedKeyword: "top apps ranked",
      appCount: 2,
      orderedAppIds: ["app-2", "app-1"],
    });

    const refreshed = await keywordPipelineService.refreshOrder(
      "US",
      ["top apps ranked"],
      { preserveUpdatedAt: true }
    );

    expect(refreshed).toHaveLength(1);
    expect(getKeyword("US", "top apps ranked")?.updatedAt).toBe(
      "2026-04-01T00:00:00.000Z"
    );
    expect(getKeyword("US", "top apps ranked")?.orderExpiresAt).toBe(
      "2026-04-14T00:00:00.000Z"
    );
    expect(listAppKeywordPositionHistory("app-1", "top apps ranked", "US")).toEqual([
      {
        appId: "app-1",
        keyword: "top apps ranked",
        country: "US",
        position: 2,
        capturedAt: "2026-04-13T00:00:00.000Z",
      },
    ]);
  });

  it("preserves the complete stored count when a partial order refresh cannot resolve count", async () => {
    upsertKeywords("US", [
      {
        keyword: "partial refresh",
        popularity: 50,
        difficultyScore: 10,
        minDifficultyScore: 5,
        appCount: 240,
        keywordMatch: "titleExactPhrase",
        orderedAppIds: ["old-1", "old-2"],
        orderExpiresAt: "2000-01-01T00:00:00.000Z",
        popularityExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    ]);

    mockRefreshAsoKeywordOrderLocal.mockResolvedValue({
      keyword: "partial refresh",
      normalizedKeyword: "partial refresh",
      appCount: null,
      orderedAppIds: ["primary-1", "primary-2"],
    });

    const refreshed = await keywordPipelineService.refreshOrder("US", [
      "partial refresh",
    ]);

    expect(refreshed).toEqual([
      expect.objectContaining({
        appCount: 240,
        orderedAppIds: ["primary-1", "primary-2"],
      }),
    ]);
    expect(getKeyword("US", "partial refresh")).toEqual(
      expect.objectContaining({
        appCount: 240,
        orderedAppIds: ["primary-1", "primary-2"],
      })
    );
  });

  it("does not persist a completely unresolved order refresh", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-04-13T00:00:00.000Z"));
    upsertKeywords("US", [
      {
        keyword: "unresolved refresh",
        popularity: 50,
        difficultyScore: 10,
        minDifficultyScore: 5,
        appCount: 240,
        keywordMatch: "titleExactPhrase",
        orderedAppIds: ["old-1", "old-2"],
        updatedAt: "2026-04-01T00:00:00.000Z",
        orderExpiresAt: "2000-01-01T00:00:00.000Z",
        popularityExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    ]);
    createAppKeyword("old-1", "unresolved refresh", "US");

    mockRefreshAsoKeywordOrderLocal.mockResolvedValue({
      keyword: "unresolved refresh",
      normalizedKeyword: "unresolved refresh",
      appCount: null,
      orderedAppIds: null,
    });

    const refreshed = await keywordPipelineService.refreshOrder("US", [
      "unresolved refresh",
    ]);

    expect(refreshed).toEqual([]);
    expect(getKeyword("US", "unresolved refresh")).toEqual(
      expect.objectContaining({
        appCount: 240,
        orderedAppIds: ["old-1", "old-2"],
        updatedAt: "2026-04-01T00:00:00.000Z",
        orderExpiresAt: "2000-01-01T00:00:00.000Z",
      })
    );
    expect(
      listAppKeywordPositionHistory("old-1", "unresolved refresh", "US")
    ).toEqual([]);
  });

  it("returns partial success and persists failed keywords", async () => {
    mockLookupAsoCacheLocal.mockResolvedValue({
      hits: [],
      misses: ["good", "bad"],
    });
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: {
        good: 40,
      },
      failedKeywords: [
        {
          keyword: "bad",
          stage: "popularity",
          reasonCode: "UPSTREAM_TIMEOUT",
          message: "timeout",
          statusCode: 504,
          retryable: true,
          attempts: 3,
          requestId: "req-1",
        },
      ],
    });
    mockEnrichAsoKeywordsLocal.mockResolvedValue({
      items: [
        {
          keyword: "good",
          normalizedKeyword: "good",
          country: "US",
          popularity: 40,
          difficultyScore: 10,
          minDifficultyScore: 8,
          isBrandKeyword: false,
          appCount: 100,
          keywordMatch: "subtitleExactPhrase",
          orderedAppIds: [],
          orderExpiresAt: "2099-01-01T00:00:00.000Z",
          popularityExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      ],
      failedKeywords: [],
    });

    const result = await keywordPipelineService.run("US", ["good", "bad"]);

    expect(result.items.map((item) => item.keyword)).toEqual(["good"]);
    expect(result.failedKeywords).toHaveLength(1);
    expect(result.filteredOut).toEqual([]);
    expect(result.failedKeywords[0].keyword).toBe("bad");
    const failures = listKeywordFailures("US");
    expect(failures).toHaveLength(1);
    expect(failures[0].keyword).toBe("bad");
  });

  it("force refresh bypasses keyword freshness and refetches popularity and difficulty", async () => {
    upsertKeywords("US", [
      {
        keyword: "fresh term",
        popularity: 10,
        difficultyScore: 20,
        minDifficultyScore: 15,
        appCount: 50,
        keywordMatch: "none",
        orderedAppIds: ["old-app"],
        orderExpiresAt: "2099-01-01T00:00:00.000Z",
        popularityExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    ]);
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: { "fresh term": 72 },
      failedKeywords: [],
    });
    mockEnrichAsoKeywordsLocal.mockResolvedValue({
      items: [
        {
          keyword: "fresh term",
          normalizedKeyword: "fresh term",
          country: "US",
          popularity: 72,
          difficultyScore: 48,
          minDifficultyScore: 32,
          isBrandKeyword: false,
          appCount: 80,
          keywordMatch: "titleAllWords",
          orderedAppIds: ["new-app"],
          orderExpiresAt: "2099-01-02T00:00:00.000Z",
          popularityExpiresAt: "2099-01-02T00:00:00.000Z",
        },
      ],
      failedKeywords: [],
    });

    const result = await keywordPipelineService.forceRefresh(
      "US",
      ["Fresh Term"],
      { allowInteractiveAuthRecovery: false }
    );

    expect(mockLookupAsoCacheLocal).not.toHaveBeenCalled();
    expect(mockFetchKeywordPopularitiesWithFailures).toHaveBeenCalledWith(
      ["fresh term"],
      { allowInteractiveAuthRecovery: false }
    );
    expect(mockEnrichAsoKeywordsLocal).toHaveBeenCalledWith("US", [
      {
        keyword: "fresh term",
        popularity: 72,
        popularityExpiresAt: expect.any(String),
      },
    ]);
    expect(result.items).toEqual([
      expect.objectContaining({
        keyword: "fresh term",
        popularity: 72,
        difficultyScore: 48,
      }),
    ]);
  });

  it("preserves complete cached data when force refresh enrichment fails", async () => {
    upsertKeywords("US", [
      {
        keyword: "stable term",
        popularity: 38,
        difficultyScore: 44,
        minDifficultyScore: 30,
        isBrandKeyword: true,
        appCount: 120,
        keywordMatch: "titleExactPhrase",
        orderedAppIds: ["app-1", "app-2"],
        orderExpiresAt: "2099-01-01T00:00:00.000Z",
        popularityExpiresAt: "2099-01-01T00:00:00.000Z",
      },
    ]);
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: { "stable term": 70 },
      failedKeywords: [],
    });
    mockEnrichAsoKeywordsLocal.mockResolvedValue({
      items: [],
      failedKeywords: [
        {
          keyword: "stable term",
          stage: "enrichment",
          reasonCode: "UPSTREAM_TIMEOUT",
          message: "timeout",
          statusCode: 504,
          retryable: true,
          attempts: 2,
        },
      ],
    });

    const result = await keywordPipelineService.forceRefresh(
      "US",
      ["stable term"],
      { allowInteractiveAuthRecovery: false }
    );

    expect(result.items).toEqual([]);
    expect(result.failedKeywords).toHaveLength(1);
    expect(getKeyword("US", "stable term")).toEqual(
      expect.objectContaining({
        popularity: 38,
        difficultyScore: 44,
        minDifficultyScore: 30,
        isBrandKeyword: true,
        appCount: 120,
        keywordMatch: "titleExactPhrase",
        orderedAppIds: ["app-1", "app-2"],
        popularityExpiresAt: "2099-01-01T00:00:00.000Z",
      })
    );
  });

  it("keeps expired metrics and the previous rank intact when background enrichment fails", async () => {
    upsertKeywords("US", [{
      ...staleRankedKeyword,
      isBrandKeyword: true,
      popularityExpiresAt: "2000-01-01T00:00:00.000Z",
    }]);
    createAppKeyword("app-1", "ranked", "US");
    const before = getKeyword("US", "ranked");
    const associations = listByApp("app-1", "US");
    mockLookupAsoCacheLocal.mockResolvedValue({ hits: [], misses: ["ranked"] });
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: { ranked: 70 }, failedKeywords: [],
    });
    mockEnrichAsoKeywordsLocal.mockRejectedValueOnce(new Error("Enrichment unavailable"));

    const result = await keywordPipelineService.refreshStartup("US", [{ keyword: "ranked", popularity: 50 }]);

    expect(result.failedKeywords).toEqual([expect.objectContaining({ keyword: "ranked", stage: "enrichment" })]);
    expect(listKeywordFailuresForApp("app-1", "US")).toEqual([
      expect.objectContaining({ keyword: "ranked", stage: "enrichment" }),
    ]);
    expect(getKeyword("US", "ranked")).toEqual(before);
    expect(listByApp("app-1", "US")).toEqual(associations);
  });

  it("records a crashed enrichment for an expired row but skips one that already recovered", async () => {
    upsertKeywords("US", [
      { ...staleRankedKeyword, popularityExpiresAt: "2000-01-01T00:00:00.000Z" },
      { ...staleRankedKeyword, keyword: "recovered" },
    ]);
    await keywordPipelineService.persistBackgroundEnrichmentCrashFailures("US", [
      { keyword: "ranked", popularity: 70 }, { keyword: "recovered", popularity: 50 },
    ], new Error("Writer unavailable"));
    expect(listKeywordFailures("US")).toEqual([
      expect.objectContaining({ keyword: "ranked", stage: "enrichment" }),
    ]);
  });

  it("commits refreshed popularity, expiry and difficulty together after background enrichment", async () => {
    jest.useFakeTimers();
    upsertKeywords("US", [{
      ...staleRankedKeyword,
      popularityExpiresAt: "2000-01-01T00:00:00.000Z",
    }]);
    const before = getKeyword("US", "ranked");
    const cache = jest.requireActual<typeof import("./aso-local-cache-service")>("./aso-local-cache-service");
    mockLookupAsoCacheLocal.mockImplementationOnce(cache.lookupAsoCacheLocal);
    mockEnrichAsoKeywordsLocal.mockImplementationOnce(cache.enrichAsoKeywordsLocal);
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: { ranked: 70 }, failedKeywords: [],
    });
    let during: ReturnType<typeof getKeyword> | undefined;
    const enrich = jest.spyOn(asoEnrichmentService, "enrichKeyword").mockImplementation(async ({ keyword, popularity }) => {
      during = getKeyword("US", keyword);
      return {
        keyword, normalizedKeyword: keyword, popularity, difficultyScore: 39,
        minDifficultyScore: 13, appCount: 110, isBrandKeyword: true,
        keywordMatch: "titleAllWords", orderedAppIds: ["app-1"], appDocs: [],
      };
    });
    try {
      const result = await keywordPipelineService.refreshStartup("US", [{ keyword: "ranked", popularity: 50 }]);
      expect(result.failedKeywords).toEqual([]);
      expect(during).toEqual(before);
      expect(getKeyword("US", "ranked")).toMatchObject({
        popularity: 70, difficultyScore: 39, minDifficultyScore: 13,
        appCount: 110, isBrandKeyword: true, orderedAppIds: ["app-1"],
        popularityExpiresAt: computePopularityExpiryIso(),
      });
    } finally {
      enrich.mockRestore();
    }
  });

  it("skips enrichment when keyword popularity is below min threshold", async () => {
    mockLookupAsoCacheLocal.mockResolvedValue({
      hits: [],
      misses: ["low", "high"],
    });
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: {
        low: 8,
        high: 40,
      },
      failedKeywords: [],
    });
    mockEnrichAsoKeywordsLocal.mockImplementation(async (_country, items) => {
      const keyword = items[0]?.keyword;
      if (keyword === "high") {
        return {
          items: [
            {
              keyword: "high",
              normalizedKeyword: "high",
              country: "US",
              popularity: 40,
              difficultyScore: 15,
              minDifficultyScore: 10,
              isBrandKeyword: false,
              appCount: 200,
              keywordMatch: "titleAllWords",
              orderedAppIds: ["app-1"],
              orderExpiresAt: "2099-01-01T00:00:00.000Z",
              popularityExpiresAt: "2099-01-01T00:00:00.000Z",
            } as any,
          ],
          failedKeywords: [],
        };
      }
      throw new Error(`Unexpected enrich keyword: ${keyword}`);
    });

    const result = await keywordPipelineService.run("US", ["low", "high"], {
      filters: { minPopularity: 10 },
    });

    expect(result.items.map((item) => item.keyword)).toEqual(["high"]);
    expect(result.failedKeywords).toEqual([]);
    expect(result.filteredOut).toEqual([
      {
        keyword: "low",
        reason: "low_popularity",
        popularity: 8,
        isBrandKeyword: null,
      },
    ]);
    expect(mockEnrichAsoKeywordsLocal).toHaveBeenCalledTimes(1);
    expect(mockEnrichAsoKeywordsLocal).toHaveBeenCalledWith("US", [
      { keyword: "high", popularity: 40, popularityExpiresAt: expect.any(String) },
    ]);
    expect(getKeyword("US", "low")?.popularity).toBe(8);
    expect(getKeyword("US", "low")?.difficultyScore).toBeNull();
  });

  it("filters out high-difficulty keywords after enrichment", async () => {
    mockLookupAsoCacheLocal.mockResolvedValue({
      hits: [],
      misses: ["easy", "hard"],
    });
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: {
        easy: 35,
        hard: 50,
      },
      failedKeywords: [],
    });
    mockEnrichAsoKeywordsLocal.mockImplementation(async (_country, items) => {
      const keyword = items[0]?.keyword;
      if (keyword === "easy") {
        return {
          items: [
            {
              keyword: "easy",
              normalizedKeyword: "easy",
              country: "US",
              popularity: 35,
              difficultyScore: 20,
              minDifficultyScore: 15,
              appCount: 120,
              keywordMatch: "titleExactPhrase",
              orderedAppIds: ["app-1"],
              orderExpiresAt: "2099-01-01T00:00:00.000Z",
              popularityExpiresAt: "2099-01-01T00:00:00.000Z",
            } as any,
          ],
          failedKeywords: [],
        };
      }
      if (keyword === "hard") {
        return {
          items: [
            {
              keyword: "hard",
              normalizedKeyword: "hard",
              country: "US",
              popularity: 50,
              difficultyScore: 90,
              minDifficultyScore: 70,
              isBrandKeyword: false,
              appCount: 120,
              keywordMatch: "titleExactPhrase",
              orderedAppIds: ["app-1"],
              orderExpiresAt: "2099-01-01T00:00:00.000Z",
              popularityExpiresAt: "2099-01-01T00:00:00.000Z",
            } as any,
          ],
          failedKeywords: [],
        };
      }
      throw new Error(`Unexpected enrich keyword: ${keyword}`);
    });

    const result = await keywordPipelineService.run("US", ["easy", "hard"], {
      filters: { maxDifficulty: 30 },
    });

    expect(result.items.map((item) => item.keyword)).toEqual(["easy"]);
    expect(result.failedKeywords).toEqual([]);
    expect(result.filteredOut).toEqual([
      {
        keyword: "hard",
        reason: "high_difficulty",
        popularity: 50,
        difficulty: 90,
        minDifficultyScore: 70,
        isBrandKeyword: false,
      },
    ]);
  });

  it("clears a rate-limited keyword when the app retries successfully", async () => {
    mockLookupAsoCacheLocal.mockResolvedValue({
      hits: [],
      misses: ["bad"],
    });
    mockFetchKeywordPopularitiesWithFailures
      .mockResolvedValueOnce({
        popularities: {},
        failedKeywords: [
          {
            keyword: "bad",
            stage: "popularity",
            reasonCode: "RATE_LIMITED",
            message: "Popularity API request failed with status 429",
            statusCode: 429,
            retryable: true,
            attempts: 2,
          },
        ],
      })
      .mockResolvedValueOnce({
        popularities: { bad: 55 },
        failedKeywords: [],
      });
    mockEnrichAsoKeywordsLocal.mockResolvedValue({
      items: [
        {
          keyword: "bad",
          normalizedKeyword: "bad",
          country: "US",
          popularity: 55,
          difficultyScore: 15,
          minDifficultyScore: 10,
          isBrandKeyword: false,
          appCount: 90,
          keywordMatch: "titleAllWords",
          orderedAppIds: [],
          orderExpiresAt: "2099-01-01T00:00:00.000Z",
          popularityExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      ],
      failedKeywords: [],
    });

    await expect(keywordPipelineService.run("US", ["bad"])).rejects.toMatchObject({
      name: AllKeywordsFailedError.name,
      message: expect.stringContaining("All keywords failed"),
      keywordFailureStatusCodes: [429],
      keywordFailureRetryable: [true],
    });
    createAppKeyword("research-rate-limit-test", "bad", "US");
    expect(listKeywordFailuresForApp("research-rate-limit-test", "US")).toEqual([
      expect.objectContaining({
        keyword: "bad",
        stage: "popularity",
        statusCode: 429,
        retryable: true,
      }),
    ]);

    const retryResult = await keywordPipelineService.retryFailed(
      "research-rate-limit-test",
      "US"
    );
    expect(retryResult).toEqual({
      retriedCount: 1,
      succeededCount: 1,
      failedCount: 0,
    });
    expect(listKeywordFailures("US")).toHaveLength(0);
  });

  it("attaches telemetry counts for every failure stage, including failures beyond the preview", () => {
    const failures = Array.from({ length: 6 }, (_, index) => ({
      keyword: `term${index}`,
      stage: index < 5 ? ("popularity" as const) : ("enrichment" as const),
      reasonCode: "UPSTREAM_ERROR",
      message: "Service unavailable",
      statusCode: 503,
      retryable: true,
      attempts: 2,
    }));
    const error = new AllKeywordsFailedError(failures);

    expect(getErrorBugsnagMetadata(error)).toEqual({
      keywordFailureStageCounts: { popularity: 5, enrichment: 1 },
    });
  });

  it("retries app failures in max-size batches", async () => {
    const keywords = Array.from(
      { length: 101 },
      (_value, index) => `failed-${index}`
    );
    createAppKeywords("research", keywords, "US");
    upsertKeywordFailures(
      "US",
      keywords.map((keyword) => ({
        keyword,
        stage: "popularity",
        reasonCode: "TOO_MANY_REQUESTS",
        message: "429 TOO_MANY_REQUESTS",
        statusCode: 429,
        retryable: true,
        attempts: 1,
      }))
    );
    mockLookupAsoCacheLocal.mockImplementation(
      async (_country, requestedKeywords) => ({
        hits: [],
        misses: requestedKeywords,
      })
    );
    mockFetchKeywordPopularitiesWithFailures.mockImplementation(
      async (requestedKeywords) => ({
        popularities: Object.fromEntries(
          requestedKeywords.map((keyword) => [keyword, 55])
        ),
        failedKeywords: [],
      })
    );
    mockEnrichAsoKeywordsLocal.mockImplementation(async (country, items) => {
      const item = items[0];
      return {
        items: [
          {
            keyword: item.keyword,
            normalizedKeyword: item.keyword,
            country,
            popularity: item.popularity,
            difficultyScore: 15,
            minDifficultyScore: 10,
            isBrandKeyword: false,
            appCount: 90,
            keywordMatch: "titleAllWords",
            orderedAppIds: [],
            orderExpiresAt: "2099-01-01T00:00:00.000Z",
            popularityExpiresAt: "2099-01-01T00:00:00.000Z",
          },
        ],
        failedKeywords: [],
      };
    });

    const retryResult = await keywordPipelineService.retryFailed(
      "research",
      "US"
    );

    expect(retryResult).toEqual({
      retriedCount: 101,
      succeededCount: 101,
      failedCount: 0,
    });
    expect(mockFetchKeywordPopularitiesWithFailures).toHaveBeenCalledTimes(2);
    const fetchedBatches =
      mockFetchKeywordPopularitiesWithFailures.mock.calls.map(
        ([requestedKeywords, options]) => ({
          requestedKeywords,
          options,
        })
      );
    expect(
      fetchedBatches.map((batch) => batch.requestedKeywords.length)
    ).toEqual([100, 1]);
    expect(fetchedBatches.map((batch) => batch.options)).toEqual([
      { allowInteractiveAuthRecovery: false },
      { allowInteractiveAuthRecovery: false },
    ]);
    expect(
      new Set(fetchedBatches.flatMap((batch) => batch.requestedKeywords))
    ).toEqual(new Set(keywords));
    expect(listKeywordFailures("US")).toHaveLength(0);
  });

  it("retries failed metrics even when the previous complete keyword data is fresh", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-04-13T00:00:00.000Z"));
    const keywords = ["popularity failure", "enrichment failure", "recovered"];
    createAppKeywords("research", keywords, "US");
    upsertKeywords("US", keywords.map((keyword) => ({
        keyword,
        popularity: 42,
        difficultyScore: 19,
        minDifficultyScore: 12,
        appCount: 241,
        keywordMatch: "titleAllWords",
        orderedAppIds: ["app-1"],
        orderExpiresAt: "2099-01-01T00:00:00.000Z",
        popularityExpiresAt: "2099-01-01T00:00:00.000Z",
    })));
    upsertKeywordFailures(
      "US",
      keywords.map((keyword) => ({
        keyword,
        stage: keyword === "popularity failure" ? "popularity" : "enrichment",
        reasonCode: "UPSTREAM_ERROR",
        message: "error",
        statusCode: 500,
        retryable: true,
        attempts: 1,
      }))
    );
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: {},
      failedKeywords: [
        {
          keyword: "popularity failure",
          stage: "popularity",
          reasonCode: "UPSTREAM_ERROR",
          message: "error",
          statusCode: 500,
          retryable: true,
          attempts: 1,
        },
      ],
    });
    mockEnrichAsoKeywordsLocal.mockImplementation(async (country, [{ keyword }]) => {
      if (keyword === "enrichment failure") throw new Error("upstream enrichment failed");
      const existing = getKeyword(country, keyword)!;
      const refreshed = { ...existing, difficultyScore: 26, minDifficultyScore: 12, appCount: 241, keywordMatch: "titleAllWords" as const };
      upsertKeywords(country, [refreshed]);
      return { items: [refreshed], failedKeywords: [] };
    });

    await expect(
      keywordPipelineService.retryFailed("research", "US")
    ).resolves.toEqual({
      retriedCount: 3,
      succeededCount: 1,
      failedCount: 2,
    });
    expect(mockFetchKeywordPopularitiesWithFailures).toHaveBeenCalledWith(
      ["popularity failure"], { allowInteractiveAuthRecovery: false }
    );
    expect(mockEnrichAsoKeywordsLocal).toHaveBeenCalledWith(
      "US", [{ keyword: "enrichment failure", popularity: 42 }]
    );
    expect(mockEnrichAsoKeywordsLocal).toHaveBeenCalledWith(
      "US", [{ keyword: "recovered", popularity: 42 }]
    );
    expect(mockLookupAsoCacheLocal).not.toHaveBeenCalled();
    expect(mockRefreshAsoKeywordOrderLocal).not.toHaveBeenCalled();
    expect(
      new Set(listKeywordFailures("US").map((failure) => failure.keyword))
    ).toEqual(new Set(["popularity failure", "enrichment failure"]));
    expect(getKeyword("US", "popularity failure")?.difficultyScore).toBe(19);
    expect(getKeyword("US", "recovered")?.difficultyScore).toBe(26);
  });

  it("resets popularity expiry only when retrying with a newly fetched score", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-04-13T00:00:00.000Z"));
    const cachedExpiry = "2026-04-14T00:00:00.000Z";
    const keywords = ["expired", "cached"];
    createAppKeywords("research", keywords, "US");
    upsertKeywords("US", keywords.map((keyword) => ({
      keyword,
      popularity: 42,
      difficultyScore: 19,
      minDifficultyScore: 12,
      appCount: 10,
      keywordMatch: "titleAllWords",
      orderedAppIds: ["app-1"],
      orderExpiresAt: cachedExpiry,
      popularityExpiresAt: keyword === "expired" ? "2026-04-12T00:00:00.000Z" : cachedExpiry,
    })));
    upsertKeywordFailures("US", keywords.map((keyword) => ({
      keyword,
      stage: keyword === "expired" ? "popularity" : "enrichment",
      reasonCode: "UPSTREAM_ERROR",
      message: "error",
      retryable: true,
      attempts: 1,
    })));
    mockFetchKeywordPopularitiesWithFailures.mockResolvedValue({
      popularities: { expired: 55 },
      failedKeywords: [],
    });
    const actualLocalCache = jest.requireActual<typeof import("./aso-local-cache-service")>(
      "./aso-local-cache-service"
    );
    mockEnrichAsoKeywordsLocal
      .mockImplementationOnce(actualLocalCache.enrichAsoKeywordsLocal)
      .mockImplementationOnce(actualLocalCache.enrichAsoKeywordsLocal);
    const enrich = jest.spyOn(asoEnrichmentService, "enrichKeyword").mockImplementation(
      async ({ keyword, popularity }) => ({
        keyword,
        normalizedKeyword: keyword,
        popularity,
        difficultyScore: 26,
        minDifficultyScore: 15,
        isBrandKeyword: false,
        appCount: 10,
        keywordMatch: "titleAllWords",
        orderedAppIds: ["app-1"],
        appDocs: [],
      })
    );

    try {
      await expect(keywordPipelineService.retryFailed("research", "US")).resolves.toEqual({
        retriedCount: 2,
        succeededCount: 2,
        failedCount: 0,
      });
      expect(getKeyword("US", "expired")).toMatchObject({
        popularity: 55,
        popularityExpiresAt: computePopularityExpiryIso(),
      });
      expect(getKeyword("US", "cached")).toMatchObject({
        popularity: 42,
        popularityExpiresAt: cachedExpiry,
      });
    } finally {
      enrich.mockRestore();
    }
  });

  it("persists each enriched keyword as soon as that keyword finishes", async () => {
    const firstDone = createDeferred<void>();
    const secondDone = createDeferred<void>();
    let runSettled = false;

    mockEnrichAsoKeywordsLocal.mockImplementation(async (_country, items) => {
      const keyword = items[0]?.keyword;
      if (keyword === "fast") {
        await firstDone.promise;
        upsertKeywords("US", [
          {
            keyword: "fast",
            popularity: 55,
            difficultyScore: 22,
            minDifficultyScore: 15,
            appCount: 120,
            keywordMatch: "titleExactPhrase",
            orderedAppIds: ["app-1"],
            orderExpiresAt: "2099-01-01T00:00:00.000Z",
            popularityExpiresAt: "2099-01-01T00:00:00.000Z",
          },
        ]);
        return {
          items: [
            {
              keyword: "fast",
              normalizedKeyword: "fast",
              country: "US",
              popularity: 55,
              difficultyScore: 22,
              minDifficultyScore: 15,
              appCount: 120,
              keywordMatch: "titleExactPhrase",
              orderedAppIds: ["app-1"],
              orderExpiresAt: "2099-01-01T00:00:00.000Z",
              popularityExpiresAt: "2099-01-01T00:00:00.000Z",
            } as any,
          ],
          failedKeywords: [],
        };
      }
      await secondDone.promise;
      upsertKeywords("US", [
        {
          keyword: "slow",
          popularity: 60,
          difficultyScore: 30,
          minDifficultyScore: 20,
          appCount: 140,
          keywordMatch: "subtitleExactPhrase",
          orderedAppIds: ["app-2"],
          orderExpiresAt: "2099-01-01T00:00:00.000Z",
          popularityExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      ]);
      return {
        items: [
          {
            keyword: "slow",
            normalizedKeyword: "slow",
            country: "US",
            popularity: 60,
            difficultyScore: 30,
            minDifficultyScore: 20,
            appCount: 140,
            keywordMatch: "subtitleExactPhrase",
            orderedAppIds: ["app-2"],
            orderExpiresAt: "2099-01-01T00:00:00.000Z",
            popularityExpiresAt: "2099-01-01T00:00:00.000Z",
          } as any,
        ],
        failedKeywords: [],
      };
    });

    const runPromise = keywordPipelineService
      .enrichAndPersist("US", [
        { keyword: "fast", popularity: 55 },
        { keyword: "slow", popularity: 60 },
      ])
      .then((result) => {
        runSettled = true;
        return result;
      });

    firstDone.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(getKeyword("US", "fast")?.difficultyScore).toBe(22);
    expect(runSettled).toBe(false);

    secondDone.resolve();
    const result = await runPromise;
    expect(result.items.map((item) => item.keyword)).toEqual(["fast", "slow"]);
    expect(result.failedKeywords).toHaveLength(0);
  });

  it("persists failed enrichment keywords before other pending keywords finish", async () => {
    const failureDone = createDeferred<void>();
    const successDone = createDeferred<void>();
    let runSettled = false;

    mockEnrichAsoKeywordsLocal.mockImplementation(async (_country, items) => {
      const keyword = items[0]?.keyword;
      if (keyword === "fail-first") {
        await failureDone.promise;
        return {
          items: [],
          failedKeywords: [
            {
              keyword: "fail-first",
              stage: "enrichment",
              reasonCode: "RATE_LIMITED",
              message: "429",
              statusCode: 429,
              retryable: true,
              attempts: 1,
            } as any,
          ],
        };
      }
      await successDone.promise;
      upsertKeywords("US", [
        {
          keyword: "succeed-later",
          popularity: 65,
          difficultyScore: 34,
          minDifficultyScore: 22,
          appCount: 150,
          keywordMatch: "titleAllWords",
          orderedAppIds: ["app-3"],
          orderExpiresAt: "2099-01-01T00:00:00.000Z",
          popularityExpiresAt: "2099-01-01T00:00:00.000Z",
        },
      ]);
      return {
        items: [
          {
            keyword: "succeed-later",
            normalizedKeyword: "succeed-later",
            country: "US",
            popularity: 65,
            difficultyScore: 34,
            minDifficultyScore: 22,
            appCount: 150,
            keywordMatch: "titleAllWords",
            orderedAppIds: ["app-3"],
            orderExpiresAt: "2099-01-01T00:00:00.000Z",
            popularityExpiresAt: "2099-01-01T00:00:00.000Z",
          } as any,
        ],
        failedKeywords: [],
      };
    });

    const runPromise = keywordPipelineService
      .enrichAndPersist("US", [
        { keyword: "fail-first", popularity: 40 },
        { keyword: "succeed-later", popularity: 65 },
      ])
      .then((result) => {
        runSettled = true;
        return result;
      });

    failureDone.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    const failuresAfterFirst = listKeywordFailures("US");
    expect(failuresAfterFirst.map((entry) => entry.keyword)).toContain(
      "fail-first"
    );
    expect(runSettled).toBe(false);

    successDone.resolve();
    const result = await runPromise;
    expect(result.items.map((item) => item.keyword)).toEqual(["succeed-later"]);
    expect(result.failedKeywords.map((entry) => entry.keyword)).toEqual([
      "fail-first",
    ]);
  });
});
