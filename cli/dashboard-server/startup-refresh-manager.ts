import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PopularityAuthRecovery } from "../services/keywords/aso-popularity-service";
import type { ObserveDashboardSignIn } from "./auth-state";
import type { KeywordRefreshItem } from "../db/keyword-refresh-candidates";
import { normalizeKeyword } from "../shared/aso-keyword-utils";
import { getKeywordCooldownDeadline, type FailedKeyword } from "../shared/aso-keyword-types";
import { AllKeywordsFailedError } from "../services/keywords/keyword-failure-summary";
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
  retryAt: number | null;
  requiresReauthentication: boolean;
  authOperationId?: string;
  errorCode?: "PRIMARY_APP_ID_RECONFIGURE_REQUIRED";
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
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

type RefreshBatchResult = {
  items: readonly { keyword: string }[];
  failedKeywords: readonly FailedKeyword[];
};

type StartupRefreshDeps = {
  country: string;
  loadCandidates: (
    country: string,
    nowMs: number
  ) => Promise<StartupRefreshCandidates>;
  enrichKeywords: (
    country: string,
    items: KeywordRefreshItem[],
    authRecovery?: PopularityAuthRecovery
  ) => Promise<RefreshBatchResult>;
  isForegroundBusy: () => boolean;
  createAuthRecovery?: (observeSignIn: ObserveDashboardSignIn, signal: AbortSignal) => PopularityAuthRecovery;
  reportError?: (error: unknown, metadata: Record<string, unknown>) => void;
  isAuthReauthRequiredError?: (error: unknown) => boolean;
  nowMs?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  keywordBatchSize?: number;
};

export type StartupRefreshManager = {
  start: () => void;
  resumeAfterSetup: () => boolean;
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
    retryAt: null,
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

export function createStartupRefreshManager(
  deps: StartupRefreshDeps
): StartupRefreshManager {
  const nowMs = () => deps.nowMs?.() ?? Date.now();
  const sleep = async (ms: number, signal: AbortSignal) => {
    try {
      await (deps.sleep?.(ms, signal) ?? delay(ms, undefined, { signal }));
    } catch (error) {
      if (!signal.aborted || (error as NodeJS.ErrnoException)?.code !== "ABORT_ERR") throw error;
    }
  };
  const keywordBatchSize = Math.min(
    100,
    Math.max(1, Math.floor(deps.keywordBatchSize ?? STARTUP_KEYWORD_REFRESH_BATCH_SIZE))
  );

  let state: StartupRefreshState = initialState();
  let runPromise: Promise<void> | null = null;
  let stopController: AbortController;
  let authRecovery: PopularityAuthRecovery | undefined;

  const setFailure = (error: unknown, metadata: Record<string, unknown>) => {
    const isAuthReauthRequired =
      deps.isAuthReauthRequiredError?.(error) === true;
    if (!state.lastError) {
      state.lastError = errorToMessage(error);
    }
    if (isAuthReauthRequired) {
      state.requiresReauthentication = true;
      state.lastError = errorToMessage(error);
    }
    if ((error as { code?: string } | null)?.code === "PRIMARY_APP_ID_RECONFIGURE_REQUIRED") {
      state.errorCode = "PRIMARY_APP_ID_RECONFIGURE_REQUIRED";
      state.lastError = errorToMessage(error);
    }
    deps.reportError?.(error, metadata);
  };

  const waitWhileForegroundBusy = async (signal: AbortSignal) => {
    while (!signal.aborted && deps.isForegroundBusy()) {
      await sleep(FOREGROUND_PAUSE_MS, signal);
    }
  };

  const waitForApple = async (retryAt: number, signal: AbortSignal) => {
    let remaining = retryAt - nowMs();
    if (signal.aborted || remaining <= 0) return;

    state.retryAt = retryAt;
    try {
      while (!signal.aborted && remaining > 0) {
        await sleep(Math.min(remaining, MAX_TIMER_DELAY_MS), signal);
        remaining = retryAt - nowMs();
      }
    } finally {
      state.retryAt = null;
    }
  };

  const enrichBatch = async (batch: KeywordRefreshItem[], signal: AbortSignal) => {
    const enrich = () => deps.enrichKeywords(deps.country, batch, ...(authRecovery ? [authRecovery] : []));
    try {
      return await enrich();
    } catch (error) {
      if (deps.isAuthReauthRequiredError?.(error) || !isTransientStartupFailure(error)) throw error;
      if (signal.aborted) return null;
      await sleep(RETRY_DELAY_MS, signal);
      await waitWhileForegroundBusy(signal);
      return signal.aborted ? null : enrich();
    }
  };

  const retryDeferredBatch = async (batch: KeywordRefreshItem[], signal: AbortSignal) => {
    let pending = batch;
    while (pending.length > 0 && !signal.aborted) {
      await waitWhileForegroundBusy(signal);
      if (signal.aborted) return;

      const metadata = { phase: "startup-keyword-refresh", batchSize: pending.length };
      let result: RefreshBatchResult | null;
      try {
        result = await enrichBatch(pending, signal);
      } catch (error) {
        if (signal.aborted && error === signal.reason) return;
        state.counters.failedKeywordCount += pending.length;
        setFailure(error, metadata);
        return;
      }
      if (!result) return;

      const refreshed = new Set(result.items.map(({ keyword }) => normalizeKeyword(keyword)));
      const failures = new Map(result.failedKeywords.map((failure) => [normalizeKeyword(failure.keyword), failure]));
      const deferred: KeywordRefreshItem[] = [];
      const terminalFailures: FailedKeyword[] = [];
      let retryAt = 0;
      let missingResultCount = 0;
      for (const item of pending) {
        const keyword = normalizeKeyword(item.keyword);
        if (refreshed.has(keyword)) {
          state.counters.refreshedKeywordCount++;
          continue;
        }
        const failure = failures.get(keyword);
        const deadline = getKeywordCooldownDeadline(failure);
        if (deadline !== null) {
          deferred.push(item);
          retryAt = Math.max(retryAt, deadline);
          continue;
        }
        if (failure) terminalFailures.push(failure);
        else missingResultCount++;
      }
      state.counters.failedKeywordCount += terminalFailures.length + missingResultCount;
      if (terminalFailures.length > 0) {
        setFailure(new AllKeywordsFailedError(terminalFailures, "Keyword refresh failed"), {
          ...metadata, failedCount: terminalFailures.length,
        });
      }
      if (missingResultCount > 0) {
        setFailure(new Error("Keyword refresh returned no result."), {
          ...metadata, failedCount: missingResultCount,
        });
      }

      pending = deferred;
      if (pending.length > 0) await waitForApple(retryAt, signal);
    }
  };

  const refreshKeywordsInBatches = async (signal: AbortSignal): Promise<void> => {
    const candidates = await deps.loadCandidates(deps.country, nowMs());
    try {
      if (signal.aborted) return;
      state.counters.eligibleKeywordCount = candidates.count;
      for (
        let offset = 0;
        offset < candidates.count && !signal.aborted && !state.requiresReauthentication && !state.errorCode;
        offset += keywordBatchSize
      ) {
        const batch = await candidates.readBatch(offset, keywordBatchSize);
        await retryDeferredBatch(batch, signal);
      }
    } finally {
      await candidates.close();
    }
  };

  const run = async (signal: AbortSignal): Promise<void> => {
    state = {
      status: "running",
      runId: randomUUID(),
      startedAt: new Date(nowMs()).toISOString(),
      finishedAt: null,
      lastError: null,
      retryAt: null,
      requiresReauthentication: false,
      stopRequested: false,
      counters: initialCounters(),
    };
    await refreshKeywordsInBatches(signal);

    const finalStatus: StartupRefreshStatus =
      state.requiresReauthentication ? "failed" : signal.aborted ? "stopped" : state.lastError ? "failed" : "completed";

    state = {
      ...state,
      status: finalStatus,
      finishedAt: new Date(nowMs()).toISOString(),
      stopRequested: false,
    };
  };

  function start(previousRecovery?: PopularityAuthRecovery): boolean {
    if (runPromise) return false;
    stopController = new AbortController();
    const signal = stopController.signal;
    const observeSignIn: ObserveDashboardSignIn = async (signIn) => {
      state.authOperationId = signIn.operationId;
      try {
        return await signIn.result;
      } finally {
        if (stopController.signal === signal) delete state.authOperationId;
      }
    };
    authRecovery = deps.createAuthRecovery?.(observeSignIn, signal);
    if (authRecovery) {
      if (previousRecovery) {
        authRecovery.triedRenewal = previousRecovery.triedRenewal;
        authRecovery.triedSignIn = previousRecovery.triedSignIn;
      }
      authRecovery.signal = signal;
    }
    runPromise = run(signal)
      .catch((error) => {
        if (!signal.aborted) setFailure(error, { phase: "startup-refresh-unhandled" });
        state = {
          ...state,
          status: signal.aborted ? "stopped" : "failed",
          finishedAt: new Date(nowMs()).toISOString(),
          stopRequested: false,
        };
      })
      .finally(() => {
        delete state.authOperationId;
        runPromise = null;
      });
    return true;
  }

  return {
    start: () => { start(); },
    resumeAfterSetup: () => state.status === "failed" &&
      state.errorCode === "PRIMARY_APP_ID_RECONFIGURE_REQUIRED" && start(authRecovery),
    stop: (runId) => {
      if (!runPromise || state.status !== "running" || state.runId !== runId) return false;
      state = {
        ...state,
        stopRequested: true,
      };
      stopController.abort();
      return true;
    },
    getState: () => ({
      ...state,
      counters: { ...state.counters },
    }),
  };
}
