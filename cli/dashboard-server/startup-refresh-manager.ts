import { randomUUID } from "node:crypto";
import type { KeywordRefreshItem } from "../db/keyword-refresh-candidates";
import {
  isKnownTransientStatusCode,
  isTransientTransportFailure,
} from "../shared/aso-transient-error";

export type StartupRefreshStatus =
  | "idle"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export type StartupRefreshCounters = {
  eligibleKeywordCount: number;
  refreshedKeywordCount: number;
  failedKeywordCount: number;
};

export type StartupRefreshState = {
  status: StartupRefreshStatus;
  runId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  requiresReauthentication: boolean;
  stopRequested: boolean;
  counters: StartupRefreshCounters;
};

export type StartupRefreshCandidates = {
  count: number;
  readBatch: (offset: number, limit: number) => Promise<KeywordRefreshItem[]>;
  close: () => Promise<void>;
};

export const STARTUP_KEYWORD_REFRESH_BATCH_SIZE = 25;
const FOREGROUND_PAUSE_MS = 300;
const RETRY_DELAY_MS = 500;

type StartupRefreshDeps = {
  country: string;
  loadCandidates: (
    country: string,
    nowMs: number
  ) => Promise<StartupRefreshCandidates>;
  enrichKeywords: (
    country: string,
    items: KeywordRefreshItem[]
  ) => Promise<unknown>;
  isForegroundBusy: () => boolean;
  reportError?: (error: unknown, metadata: Record<string, unknown>) => void;
  isAuthReauthRequiredError?: (error: unknown) => boolean;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  keywordBatchSize?: number;
};

export type StartupRefreshManager = {
  start: () => void;
  stop: (runId: string) => boolean;
  getState: () => StartupRefreshState;
};

function initialCounters(): StartupRefreshCounters {
  return {
    eligibleKeywordCount: 0,
    refreshedKeywordCount: 0,
    failedKeywordCount: 0,
  };
}

function initialState(): StartupRefreshState {
  return {
    status: "idle",
    runId: null,
    startedAt: null,
    finishedAt: null,
    lastError: null,
    requiresReauthentication: false,
    stopRequested: false,
    counters: initialCounters(),
  };
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== "") {
    return error.message;
  }
  const raw = String(error ?? "");
  return raw.trim() || "Background refresh failed.";
}

function isExhaustedBatchFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.trim();
  if (!message) return false;
  return message.startsWith("All keywords failed (");
}

function isTransientStartupFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (typeof statusCode === "number" && isKnownTransientStatusCode(statusCode)) {
    return true;
  }
  return isTransientTransportFailure({
    code: String((error as { code?: unknown }).code ?? ""),
    message: String((error as { message?: unknown }).message ?? ""),
  });
}

async function withOneRetry(
  operation: () => Promise<void>,
  sleep: (ms: number) => Promise<void>,
  shouldRetry?: (error: unknown) => boolean
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (shouldRetry?.(error) === false) {
      throw error;
    }
    await sleep(RETRY_DELAY_MS);
    await operation();
  }
}

export function createStartupRefreshManager(
  deps: StartupRefreshDeps
): StartupRefreshManager {
  const nowMs = () => deps.nowMs?.() ?? Date.now();
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const keywordBatchSize = Math.min(
    100,
    Math.max(1, Math.floor(deps.keywordBatchSize ?? STARTUP_KEYWORD_REFRESH_BATCH_SIZE))
  );

  let state: StartupRefreshState = initialState();
  let runPromise: Promise<void> | null = null;
  let stopRequested = false;

  const setFailure = (error: unknown, metadata: Record<string, unknown>) => {
    const isAuthReauthRequired =
      deps.isAuthReauthRequiredError?.(error) === true;
    if (!state.lastError) {
      state.lastError = errorToMessage(error);
    }
    if (isAuthReauthRequired) {
      state.requiresReauthentication = true;
    }
    deps.reportError?.(error, metadata);
  };

  const refreshKeywordsInBatches = async (): Promise<void> => {
    const candidates = await deps.loadCandidates(deps.country, nowMs());
    try {
      if (stopRequested) return;
      state.counters.eligibleKeywordCount = candidates.count;
      for (
        let offset = 0;
        offset < candidates.count && !stopRequested;
        offset += keywordBatchSize
      ) {
        const batch = await candidates.readBatch(offset, keywordBatchSize);
        while (deps.isForegroundBusy()) {
          if (stopRequested) break;
          await sleep(FOREGROUND_PAUSE_MS);
        }
        if (stopRequested) break;
        try {
          await withOneRetry(
            async () => {
              await deps.enrichKeywords(deps.country, batch);
            },
            sleep,
            (error) => {
              if (deps.isAuthReauthRequiredError?.(error) === true) {
                return false;
              }
              if (isExhaustedBatchFailure(error)) {
                return false;
              }
              return isTransientStartupFailure(error);
            }
          );
          state.counters.refreshedKeywordCount += batch.length;
        } catch (error) {
          const isAuthReauthRequired =
            deps.isAuthReauthRequiredError?.(error) === true;
          state.counters.failedKeywordCount += batch.length;
          setFailure(error, {
            phase: "startup-keyword-refresh",
            batchSize: batch.length,
            keywordPreview: batch.slice(0, 5).map((item) => item.keyword),
            isAuthReauthRequired,
          });
          if (isAuthReauthRequired) {
            break;
          }
        }
      }
    } finally {
      await candidates.close();
    }
  };

  const run = async (): Promise<void> => {
    state = {
      status: "running",
      runId: randomUUID(),
      startedAt: new Date(nowMs()).toISOString(),
      finishedAt: null,
      lastError: null,
      requiresReauthentication: false,
      stopRequested: false,
      counters: initialCounters(),
    };
    stopRequested = false;

    await refreshKeywordsInBatches();

    const finalStatus: StartupRefreshStatus =
      state.requiresReauthentication || (!stopRequested && state.lastError)
        ? "failed"
        : stopRequested
          ? "stopped"
          : "completed";

    state = {
      ...state,
      status: finalStatus,
      finishedAt: new Date(nowMs()).toISOString(),
      stopRequested: false,
    };
  };

  return {
    start: () => {
      if (runPromise) return;
      runPromise = run()
        .catch((error) => {
          setFailure(error, { phase: "startup-refresh-unhandled" });
          state = {
            ...state,
            status: "failed",
            finishedAt: new Date(nowMs()).toISOString(),
            stopRequested: false,
          };
        })
        .finally(() => {
          stopRequested = false;
          runPromise = null;
        });
    },
    stop: (runId) => {
      if (!runPromise || state.status !== "running" || state.runId !== runId) return false;
      stopRequested = true;
      state = {
        ...state,
        stopRequested: true,
      };
      return true;
    },
    getState: () => ({
      ...state,
      counters: { ...state.counters },
    }),
  };
}
