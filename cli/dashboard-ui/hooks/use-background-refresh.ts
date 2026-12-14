import { useCallback, useEffect, useRef, useState } from "react";
import { DashboardApiError, apiWrite, getDashboardApiErrorCode, toActionableErrorMessage } from "../app-helpers";
import { useStatusPoll } from "./use-status-poll";
import type { StatusMessage } from "../components/status-banners";

const REFRESH_STATUS_POLL_MS = 10_000;
const COMPLETION_FEEDBACK_MS = 4_000;

type RefreshSnapshot = {
  status: "idle" | "running" | "completed" | "failed" | "stopped";
  runId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  requiresReauthentication: boolean;
  authOperationId?: string;
  errorCode?: string;
  lastError?: string | null;
  stopRequested?: boolean;
  retryAt?: number | null;
  counters: {
    eligibleKeywordCount: number;
    refreshedKeywordCount: number;
    failedKeywordCount?: number;
  };
};

type RefreshRun = {
  snapshot: RefreshSnapshot;
  showCompletion: boolean;
};

type RefreshCommand = { kind: "start" } | { kind: "stop"; runId: string };
type RefreshView = { run: RefreshRun | null; command: RefreshCommand | null };
type RefreshBanner = { text: StatusMessage; tone: "muted" | "success" | "error"; canRetry?: boolean };

type BackgroundRefreshOptions = {
  observeSignIn: (operationId: string) => Promise<boolean>;
  openSetupForAccessError: (error: unknown) => boolean;
  onRunCompleted: () => Promise<unknown>;
  showError: (message: string) => void;
};

function runKey(snapshot: RefreshSnapshot): string | null {
  return snapshot.runId ?? snapshot.startedAt ?? snapshot.finishedAt ?? null;
}

function getBanner(
  { run, command }: RefreshView,
  checkingKeywordSignIn: boolean
): RefreshBanner | null {
  if (checkingKeywordSignIn) {
    return { text: "Reauthenticating with Apple...", tone: "muted" };
  }
  if (command?.kind === "start") return { text: "Refreshing local data in background...", tone: "muted" };
  if (!run) return null;
  const { status, counters, retryAt, stopRequested, authOperationId, errorCode, requiresReauthentication } = run.snapshot;
  if (status === "completed" && run.showCompletion) return { text: "Refreshed.", tone: "success" };
  const { eligibleKeywordCount, refreshedKeywordCount, failedKeywordCount = 0 } = counters;
  const progress = eligibleKeywordCount > 0 ? `${refreshedKeywordCount}/${eligibleKeywordCount} keywords` : "";
  if (status === "running") {
    if (command?.kind === "stop" || stopRequested) return { text: "Stopping background refresh...", tone: "muted" };
    if (authOperationId) return { text: "Reauthenticating with Apple...", tone: "muted" };
    if (retryAt != null) {
      const time = new Date(retryAt).toLocaleTimeString(undefined, {
        hour: "numeric", minute: "2-digit", second: "2-digit",
      });
      return { text: `Waiting for Apple. Refresh resumes at ${time} (${progress}).`, tone: "muted" };
    }
    return { text: `Refreshing local data in background${progress ? ` (${progress})` : ""}...`, tone: "muted" };
  }
  if (status === "failed") {
    if (errorCode === "PRIMARY_APP_ID_RECONFIGURE_REQUIRED") {
      return { text: "Choose an accessible Primary App ID to resume background refresh.", tone: "error", canRetry: true };
    }
    if (requiresReauthentication) {
      return { text: "Apple Search Ads sign-in failed. Retry background refresh when you’re ready to sign in.", tone: "error", canRetry: true };
    }
    if (failedKeywordCount === 0) return { text: "Background refresh failed.", tone: "error", canRetry: true };
    return {
      text: [
        { tone: refreshedKeywordCount > 0 ? "success" : "error", text: `Refreshed ${progress}.` },
        { tone: "error", text: `${failedKeywordCount} failed.` },
      ],
      tone: "error",
      canRetry: true,
    };
  }
  return null;
}

export function useBackgroundRefresh({
  observeSignIn, openSetupForAccessError, onRunCompleted, showError,
}: BackgroundRefreshOptions) {
  const [view, setView] = useState<RefreshView>({ run: null, command: null });
  const current = useRef(view);
  const syncedCompletion = useRef<string | null>(null);
  const requestedSetupForRun = useRef<string | null>(null);

  const publish = useCallback((next: RefreshView) => {
    current.current = next;
    setView(next);
  }, []);

  const observeStatus = useCallback((snapshot: RefreshSnapshot, manualStart = false) => {
    const previous = current.current.run;
    const key = runKey(snapshot);
    const sameRun = key !== null && previous !== null && runKey(previous.snapshot) === key;
    const showCompletion = key !== null && (manualStart || (sameRun && previous.showCompletion)) &&
      (snapshot.status === "running" || snapshot.status === "completed");
    publish({ ...current.current, run: { snapshot, showCompletion } });
  }, [publish]);

  const snapshot = view.run?.snapshot;
  const beginCommand = useStatusPoll(
    "/api/aso/refresh-status",
    !snapshot || snapshot.status === "idle" || snapshot.status === "running" || Boolean(snapshot.errorCode),
    REFRESH_STATUS_POLL_MS,
    observeStatus
  );

  const runCommand = useCallback(async (command: RefreshCommand) => {
    const run = current.current.run;
    const snapshot = run?.snapshot;
    if (command.kind === "start") {
      if (snapshot?.status === "running") return;
      if (snapshot?.errorCode === "PRIMARY_APP_ID_RECONFIGURE_REQUIRED") {
        openSetupForAccessError(new DashboardApiError(snapshot.lastError ?? "", 403, snapshot.errorCode));
        return;
      }
    } else {
      if (snapshot?.runId !== command.runId) return;
      if (command.kind === "stop" && (snapshot.status !== "running" || snapshot.stopRequested)) return;
    }

    const finish = beginCommand();
    if (!finish) return;
    publish({ command, run });
    try {
      if (command.kind === "stop") {
        const result = await apiWrite<RefreshSnapshot>("POST", "/api/aso/refresh/stop", { runId: command.runId });
        if (result.runId === command.runId && current.current.run?.snapshot.runId === command.runId) {
          observeStatus(result);
        }
      } else {
        const result = await apiWrite<RefreshSnapshot>("POST", "/api/aso/refresh/start", {});
        observeStatus(result, true);
      }
    } catch (error) {
      // A superseded command leaves the last observation in place until the next status read.
      if (getDashboardApiErrorCode(error) !== "REFRESH_CHANGED") {
        showError(toActionableErrorMessage(error, command.kind === "stop"
          ? "Failed to stop background refresh"
          : "Failed to restart background refresh"));
      }
    } finally {
      publish({ ...current.current, command: null });
      finish();
    }
  }, [beginCommand, observeStatus, openSetupForAccessError, publish, showError]);

  const authOperationId = snapshot?.authOperationId;
  useEffect(() => {
    if (authOperationId) void observeSignIn(authOperationId);
  }, [authOperationId, observeSignIn]);

  useEffect(() => {
    if (snapshot?.errorCode !== "PRIMARY_APP_ID_RECONFIGURE_REQUIRED" ||
        !snapshot.runId || requestedSetupForRun.current === snapshot.runId) return;
    requestedSetupForRun.current = snapshot.runId;
    openSetupForAccessError(new DashboardApiError(snapshot.lastError ?? "", 403, snapshot.errorCode));
  }, [snapshot, openSetupForAccessError]);

  const completedKey = snapshot?.status === "completed" ? runKey(snapshot) : null;
  useEffect(() => {
    if (!completedKey || completedKey === syncedCompletion.current) return;
    syncedCompletion.current = completedKey;
    void onRunCompleted().catch(() => {});
  }, [completedKey, onRunCompleted]);

  const completionFeedbackKey = view.run?.showCompletion ? completedKey : null;
  useEffect(() => {
    if (!completionFeedbackKey) return;
    const timeout = window.setTimeout(() => {
      const run = current.current.run;
      if (run?.snapshot.status === "completed" && runKey(run.snapshot) === completionFeedbackKey) {
        publish({ ...current.current, run: { ...run, showCompletion: false } });
      }
    }, COMPLETION_FEEDBACK_MS);
    return () => window.clearTimeout(timeout);
  }, [completionFeedbackKey, publish]);

  const running = snapshot?.status === "running";
  const stopping = running && (view.command?.kind === "stop" || snapshot.stopRequested === true);
  const settingsStatus = stopping
    ? "Stopping refresh"
    : running && snapshot.retryAt != null ? "Waiting for Apple"
    : view.command || running
      ? "Refreshing"
      : completionFeedbackKey ? "Refreshed" : "";
  const settingsAction = running && snapshot.runId && !stopping && !view.command
    ? "stop"
    : settingsStatus ? null : "start";
  const settledDataKey = snapshot && !running &&
    (snapshot.counters.refreshedKeywordCount > 0 || (snapshot.counters.failedKeywordCount ?? 0) > 0)
    ? runKey(snapshot)
    : null;

  return {
    getBanner: (checkingKeywordSignIn: boolean) => getBanner(view, checkingKeywordSignIn),
    settingsStatus,
    settingsAction,
    settledDataKey,
    start: () => runCommand({ kind: "start" }),
    stop: () => snapshot?.runId ? runCommand({ kind: "stop", runId: snapshot.runId }) : undefined,
  };
}
