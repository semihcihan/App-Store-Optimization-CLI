import {
  createStartupRefreshManager,
  type StartupRefreshCandidates,
} from "./startup-refresh-manager";
import type { KeywordRefreshItem } from "../db/keyword-refresh-candidates";
import type { FailedKeyword } from "../shared/aso-keyword-types";
import { classifyTelemetryError } from "../shared/telemetry/bugsnag-classifier";

function enrichmentFailure(keyword: string, statusCode: number, retryAt?: number): FailedKeyword {
  return {
    keyword,
    stage: "enrichment",
    reasonCode: "ENRICHMENT_FAILED",
    message: `Apple returned HTTP ${statusCode}.`,
    statusCode,
    retryable: statusCode === 429 || statusCode >= 500,
    attempts: 1,
    retryAt,
  };
}

function fixtureCandidates(...keywords: string[]): StartupRefreshCandidates {
  return {
    count: keywords.length,
    readBatch: async (offset, limit) =>
      keywords
        .slice(offset, offset + limit)
        .map((keyword) => ({ keyword, popularity: 10 })),
    close: async () => {},
  };
}

async function waitForManagerToFinish(
  manager: ReturnType<typeof createStartupRefreshManager>
): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const state = manager.getState();
    if (
      state.status === "completed" ||
      state.status === "failed" ||
      state.status === "stopped"
    ) {
      return;
    }
    await Promise.resolve();
  }
  throw new Error("Refresh did not reach a terminal state");
}

describe("startup-refresh-manager", () => {
  it("retries failed batch once and records successful counters", async () => {
    let now = Date.parse("2026-03-07T00:00:00.000Z");
    const enrichCalls: KeywordRefreshItem[][] = [];
    const errors: unknown[] = [];

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1", "k2", "k3"),
      enrichKeywords: async (_country, items) => {
        enrichCalls.push(items);
        if (enrichCalls.length === 1) {
          throw Object.assign(new Error("transient network failure"), {
            code: "ECONNRESET",
          });
        }
        return { items, failedKeywords: [] };
      },
      isForegroundBusy: () => false,
      reportError: (error) => {
        errors.push(error);
      },
      nowMs: () => now,
      sleep: async () => {},
      keywordBatchSize: 2,
    });

    manager.start();
    now += 1000;
    await waitForManagerToFinish(manager);

    const state = manager.getState();
    expect(state.status).toBe("completed");
    expect(state.counters.eligibleKeywordCount).toBe(3);
    expect(state.counters.refreshedKeywordCount).toBe(3);
    expect(state.counters.failedKeywordCount).toBe(0);
    expect(state.requiresReauthentication).toBe(false);
    expect(enrichCalls.map((batch) => batch.map(({ keyword }) => keyword))).toEqual([
      ["k1", "k2"],
      ["k1", "k2"],
      ["k3"],
    ]);
    expect(errors).toHaveLength(0);
  });

  it("waits for a foreground edit that starts while the batch is being read", async () => {
    const candidates = fixtureCandidates("term");
    let finishRead!: (items: KeywordRefreshItem[]) => void;
    const reading = new Promise<KeywordRefreshItem[]>((resolve) => {
      finishRead = resolve;
    });
    let notifyRead!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      notifyRead = resolve;
    });
    candidates.readBatch = async () => {
      notifyRead();
      return reading;
    };
    let foregroundBusy = false;
    let finishEdit!: () => void;
    const editing = new Promise<void>((resolve) => {
      finishEdit = resolve;
    });
    let notifyPaused!: () => void;
    const foregroundPause = new Promise<void>((resolve) => {
      notifyPaused = resolve;
    });
    const sleep = async () => {
      notifyPaused();
      await editing;
    };
    const enrichKeywords = jest.fn(async (_country: string, items: KeywordRefreshItem[]) => ({ items, failedKeywords: [] }));
    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => candidates,
      enrichKeywords,
      isForegroundBusy: () => foregroundBusy,
      sleep,
    });

    manager.start();
    await readStarted;
    foregroundBusy = true;
    finishRead([{ keyword: "term", popularity: 10 }]);
    await foregroundPause;
    expect(enrichKeywords).not.toHaveBeenCalled();
    foregroundBusy = false;
    finishEdit();
    await waitForManagerToFinish(manager);
    expect(manager.getState().status).toBe("completed");
    expect(enrichKeywords).toHaveBeenCalledTimes(1);
  });

  it("does not start a batch when stopped during candidate discovery", async () => {
    let finishDiscovery!: (items: StartupRefreshCandidates) => void;
    const discovery = new Promise<StartupRefreshCandidates>((resolve) => {
      finishDiscovery = resolve;
    });
    const enrichKeywords = jest.fn(async () => ({ items: [], failedKeywords: [] }));
    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: () => discovery,
      enrichKeywords,
      isForegroundBusy: () => false,
    });

    manager.start();
    expect(manager.getState().status).toBe("running");
    expect(manager.stop(manager.getState().runId!)).toBe(true);
    const candidates = fixtureCandidates("term");
    const close = jest.spyOn(candidates, "close");
    const readBatch = jest.spyOn(candidates, "readBatch");
    finishDiscovery(candidates);
    await waitForManagerToFinish(manager);
    expect(manager.getState()).toMatchObject({
      status: "stopped",
      stopRequested: false,
    });
    expect(enrichKeywords).not.toHaveBeenCalled();
    expect(readBatch).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("stops refresh at the next batch boundary", async () => {
    const enrichCalls: KeywordRefreshItem[][] = [];
    let releaseBatch = () => {};
    let notifyStarted!: () => void;
    const batchStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const batchGate = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });

    let manager!: ReturnType<typeof createStartupRefreshManager>;
    manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1", "k2"),
      enrichKeywords: async (_country, items) => {
        enrichCalls.push(items);
        notifyStarted();
        await batchGate;
        return { items, failedKeywords: [] };
      },
      isForegroundBusy: () => false,
      nowMs: () => Date.parse("2026-03-07T00:00:00.000Z"),
      sleep: async () => {},
      keywordBatchSize: 1,
    });

    manager.start();
    await batchStarted;
    expect(manager.stop(manager.getState().runId!)).toBe(true);
    releaseBatch();
    await waitForManagerToFinish(manager);

    const state = manager.getState();
    expect(state.status).toBe("stopped");
    expect(state.stopRequested).toBe(false);
    expect(state.counters.eligibleKeywordCount).toBe(2);
    expect(state.counters.refreshedKeywordCount).toBe(1);
    expect(enrichCalls).toHaveLength(1);
  });

  it("keeps auth-required failures failed when stop is requested", async () => {
    const authError = new Error(
      "Apple Search Ads session expired. Reauthentication is required."
    );
    let rejectBatch!: (error: Error) => void;
    let notifyStarted!: () => void;
    const batchStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const batchGate = new Promise<never>((_resolve, reject) => {
      rejectBatch = reject;
    });

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1"),
      enrichKeywords: async () => {
        notifyStarted();
        return batchGate;
      },
      isForegroundBusy: () => false,
      isAuthReauthRequiredError: (error) => error === authError,
      nowMs: () => Date.parse("2026-03-07T00:00:00.000Z"),
      sleep: async () => {},
      keywordBatchSize: 1,
    });

    manager.start();
    await batchStarted;
    expect(manager.stop(manager.getState().runId!)).toBe(true);
    rejectBatch(authError);
    await waitForManagerToFinish(manager);

    const state = manager.getState();
    expect(state.status).toBe("failed");
    expect(state.requiresReauthentication).toBe(true);
    expect(state.stopRequested).toBe(false);
    expect(state.counters.failedKeywordCount).toBe(1);
  });

  it("marks batch failed when retry also fails", async () => {
    const errors: unknown[] = [];

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1"),
      enrichKeywords: async () => {
        throw Object.assign(new Error("always fails transiently"), {
          code: "ETIMEDOUT",
        });
      },
      isForegroundBusy: () => false,
      reportError: (error) => {
        errors.push(error);
      },
      nowMs: () => Date.parse("2026-03-07T00:00:00.000Z"),
      sleep: async () => {},
      keywordBatchSize: 25,
    });

    manager.start();
    await waitForManagerToFinish(manager);

    const state = manager.getState();
    expect(state.status).toBe("failed");
    expect(state.counters.refreshedKeywordCount).toBe(0);
    expect(state.counters.failedKeywordCount).toBe(1);
    expect(state.requiresReauthentication).toBe(false);
    expect(errors).toHaveLength(1);
  });

  it("does not retry deterministic non-transient batch failures", async () => {
    let enrichCalls = 0;

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1"),
      enrichKeywords: async () => {
        enrichCalls += 1;
        throw new Error("deterministic failure");
      },
      isForegroundBusy: () => false,
      nowMs: () => Date.parse("2026-03-07T00:00:00.000Z"),
      sleep: async () => {},
      keywordBatchSize: 25,
    });

    manager.start();
    await waitForManagerToFinish(manager);

    const state = manager.getState();
    expect(state.status).toBe("failed");
    expect(state.counters.refreshedKeywordCount).toBe(0);
    expect(state.counters.failedKeywordCount).toBe(1);
    expect(enrichCalls).toBe(1);
  });

  it("marks auth-required failures and allows restart after failure", async () => {
    const attemptedKeywords: string[] = [];
    const loadCandidates = jest
      .fn(async () => fixtureCandidates("after-auth"))
      .mockResolvedValueOnce(fixtureCandidates("before-auth"));

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: loadCandidates,
      enrichKeywords: async (_country, [item]) => {
        attemptedKeywords.push(item.keyword);
        if (attemptedKeywords.length === 1) {
          throw new Error(
            "Apple Search Ads session expired. Reauthentication is required."
          );
        }
        return { items: [item], failedKeywords: [] };
      },
      isForegroundBusy: () => false,
      isAuthReauthRequiredError: (error) =>
        error instanceof Error &&
        error.message.includes("Reauthentication is required"),
      nowMs: () => Date.parse("2026-03-07T00:00:00.000Z"),
      sleep: async () => {},
      keywordBatchSize: 25,
    });

    manager.start();
    await waitForManagerToFinish(manager);

    expect(manager.getState()).toEqual(
      expect.objectContaining({
        status: "failed",
        requiresReauthentication: true,
      })
    );

    await Promise.resolve();
    manager.start();
    await waitForManagerToFinish(manager);

    expect(manager.getState()).toEqual(
      expect.objectContaining({
        status: "completed",
        requiresReauthentication: false,
      })
    );
    expect(loadCandidates).toHaveBeenCalledTimes(2);
    expect(attemptedKeywords).toEqual(["before-auth", "after-auth"]);
  });

  it("stops startup refresh after first auth-required batch failure", async () => {
    let attempt = 0;

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1", "k2", "k3"),
      enrichKeywords: async () => {
        attempt += 1;
        throw new Error(
          "Apple Search Ads session expired. Reauthentication is required."
        );
      },
      isForegroundBusy: () => false,
      isAuthReauthRequiredError: (error) =>
        error instanceof Error &&
        error.message.includes("Reauthentication is required"),
      nowMs: () => Date.parse("2026-03-07T00:00:00.000Z"),
      sleep: async () => {},
      keywordBatchSize: 1,
    });

    manager.start();
    await waitForManagerToFinish(manager);

    const state = manager.getState();
    expect(state.status).toBe("failed");
    expect(state.requiresReauthentication).toBe(true);
    expect(state.counters.eligibleKeywordCount).toBe(3);
    expect(state.counters.refreshedKeywordCount).toBe(0);
    expect(state.counters.failedKeywordCount).toBe(1);
    expect(attempt).toBe(1);
  });

  it("continues after terminal keyword failures without a retry deadline", async () => {
    let enrichCalls = 0;

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1", "k2", "k3"),
      enrichKeywords: async (_country, [item]) => {
        enrichCalls += 1;
        return { items: [], failedKeywords: [enrichmentFailure(item.keyword, 503)] };
      },
      isForegroundBusy: () => false,
      nowMs: () => Date.parse("2026-03-07T00:00:00.000Z"),
      sleep: async () => {},
      keywordBatchSize: 1,
    });

    manager.start();
    await waitForManagerToFinish(manager);

    const state = manager.getState();
    expect(state.status).toBe("failed");
    expect(state.counters.eligibleKeywordCount).toBe(3);
    expect(state.counters.refreshedKeywordCount).toBe(0);
    expect(state.counters.failedKeywordCount).toBe(3);
    expect(enrichCalls).toBe(3);
  });

  it("waits for Apple and retries only deferred keywords before advancing a batch", async () => {
    let now = Date.parse("2026-03-07T00:00:00.000Z");
    const retryAt = now + 60_000;
    let wake!: () => void;
    let notifyWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => { notifyWaiting = resolve; });
    const sleep = jest.fn((ms: number) => new Promise<void>((resolve) => {
      wake = () => { now += ms; resolve(); };
      notifyWaiting();
    }));
    const enrichKeywords = jest.fn(async (_country: string, items: KeywordRefreshItem[]) => ({
      items,
      failedKeywords: [] as FailedKeyword[],
    })).mockResolvedValueOnce({
      items: [{ keyword: "refreshed", popularity: 10 }],
      failedKeywords: [
        enrichmentFailure("deferred", 429, retryAt),
        enrichmentFailure("forbidden", 403),
      ],
    });
    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("refreshed", "deferred", "forbidden", "next"),
      enrichKeywords,
      isForegroundBusy: () => false,
      nowMs: () => now,
      sleep,
      keywordBatchSize: 3,
    });

    manager.start();
    await waiting;
    expect(manager.getState()).toMatchObject({
      status: "running",
      retryAt,
      counters: { eligibleKeywordCount: 4, refreshedKeywordCount: 1, failedKeywordCount: 1 },
    });
    expect(enrichKeywords).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(60_000, expect.any(AbortSignal));

    wake();
    await waitForManagerToFinish(manager);
    expect(enrichKeywords.mock.calls.map(([, items]) => items.map(({ keyword }) => keyword))).toEqual([
      ["refreshed", "deferred", "forbidden"],
      ["deferred"],
      ["next"],
    ]);
    expect(manager.getState()).toMatchObject({
      status: "failed",
      retryAt: null,
      counters: { eligibleKeywordCount: 4, refreshedKeywordCount: 3, failedKeywordCount: 1 },
    });
  });

  it("reports all terminal outcomes in a mixed batch even when the first failure is HTTP 403", async () => {
    const failures = [
      ...Array.from({ length: 5 }, (_, index) => enrichmentFailure(`forbidden-${index}`, 403)),
      { ...enrichmentFailure("unavailable", 503), stage: "order" as const },
    ];
    const reportError = jest.fn();
    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("ok", ...failures.map(({ keyword }) => keyword)),
      enrichKeywords: async () => ({ items: [{ keyword: "ok" }], failedKeywords: failures }),
      isForegroundBusy: () => false,
      reportError,
    });
    manager.start();
    await waitForManagerToFinish(manager);

    expect(reportError).toHaveBeenCalledTimes(1);
    const [error, metadata] = reportError.mock.calls[0];
    expect(error).toMatchObject({
      keywordFailureStatusCodes: [403, 403, 403, 403, 403, 503],
      keywordFailureRetryable: [false, false, false, false, false, true],
    });
    expect(classifyTelemetryError(error, metadata).report).toBe(true);
    expect(manager.getState().counters).toEqual({
      eligibleKeywordCount: 7, refreshedKeywordCount: 1, failedKeywordCount: 6,
    });
  });

  it("cancels an Apple cooldown promptly without counting deferred keywords as failures", async () => {
    const now = Date.parse("2026-03-07T00:00:00.000Z");
    const retryAt = now + 60 * 60_000;
    const candidates = fixtureCandidates("deferred", "next");
    const close = jest.spyOn(candidates, "close");
    const enrichKeywords = jest.fn(async () => ({
      items: [],
      failedKeywords: [enrichmentFailure("deferred", 429, retryAt)],
    }));
    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => candidates,
      enrichKeywords,
      isForegroundBusy: () => false,
      nowMs: () => now,
      keywordBatchSize: 1,
    });

    manager.start();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(manager.getState().retryAt).toBe(retryAt);
    expect(manager.stop(manager.getState().runId!)).toBe(true);
    await waitForManagerToFinish(manager);
    expect(manager.getState()).toMatchObject({
      status: "stopped",
      retryAt: null,
      counters: { eligibleKeywordCount: 2, refreshedKeywordCount: 0, failedKeywordCount: 0 },
    });
    expect(enrichKeywords).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
