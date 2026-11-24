import {
  createStartupRefreshManager,
  type StartupRefreshCandidates,
} from "./startup-refresh-manager";
import type { KeywordRefreshItem } from "../db/keyword-refresh-candidates";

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
    const enrichKeywords = jest.fn(async () => []);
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
    const enrichKeywords = jest.fn(async () => []);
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
    const batchGate = new Promise<void>((_resolve, reject) => {
      rejectBatch = reject;
    });

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1"),
      enrichKeywords: async () => {
        notifyStarted();
        await batchGate;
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

  it("does not retry exhausted all-keywords-failed batches", async () => {
    let enrichCalls = 0;

    const manager = createStartupRefreshManager({
      country: "US",
      loadCandidates: async () => fixtureCandidates("k1", "k2", "k3"),
      enrichKeywords: async () => {
        enrichCalls += 1;
        throw new Error("All keywords failed (1): k1:INSUFFICIENT_DOCS(503)");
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
});
