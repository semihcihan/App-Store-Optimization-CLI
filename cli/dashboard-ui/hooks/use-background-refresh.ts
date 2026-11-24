import { useCallback, useEffect, useRef, useState } from "react";
import { apiWrite, getDashboardApiErrorCode, toActionableErrorMessage } from "../app-helpers";
import type { DashboardAuthStatus } from "./use-auth-flow";
import { useStatusPoll } from "./use-status-poll";

const REFRESH_STATUS_POLL_MS = 10_000;
const COMPLETION_FEEDBACK_MS = 4_000;

type RefreshSnapshot = {
  status: "idle" | "running" | "completed" | "failed" | "stopped";
  runId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  requiresReauthentication: boolean;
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
  recovery?: "sign-in" | "signed-in" | "unavailable";
};

type RefreshCommand = { kind: "start" } | { kind: "stop" | "resume"; runId: string };
type RefreshView = { run: RefreshRun | null; command: RefreshCommand | null };
type RefreshBanner = { text: string; tone: "muted" | "error"; canRetry?: boolean };

type BackgroundRefreshOptions = {
  authStatus: DashboardAuthStatus;
  requestReauthentication: () => Promise<boolean>;
  onRunCompleted: () => Promise<unknown>;
  showError: (message: string) => void;
};

function runKey(snapshot: RefreshSnapshot): string | null {
  return snapshot.runId ?? snapshot.startedAt ?? snapshot.finishedAt ?? null;
}

function blocksKeywordMutations(view: RefreshView, authStatus: DashboardAuthStatus): boolean {
  if (!view.run?.snapshot.requiresReauthentication) return false;
  if (view.command?.kind === "resume") return true;
  return view.run.recovery !== "signed-in" && !(
    view.run.recovery === "unavailable" && authStatus === "succeeded"
  );
}

function getBanner(
  { run, command }: RefreshView,
  authStatus: DashboardAuthStatus,
  checkingKeywordSignIn: boolean,
  blockedBySignIn: boolean
): RefreshBanner | null {
  if (command?.kind === "resume") return { text: "Resuming background refresh...", tone: "muted" };
  if (run?.recovery === "sign-in" && authStatus !== "failed") {
    return { text: "Reauthenticating with Apple...", tone: "muted" };
  }
  if (checkingKeywordSignIn) {
    return { text: "Reauthenticating with Apple...", tone: blockedBySignIn ? "error" : "muted" };
  }
  if (blockedBySignIn) return { text: "Apple reauthentication required.", tone: "error" };
  if (command?.kind === "start") return { text: "Refreshing local data in background...", tone: "muted" };
  if (!run) return null;
  const { status, counters, retryAt, stopRequested } = run.snapshot;
  if (status === "completed" && run.showCompletion) return { text: "Refreshed.", tone: "muted" };
  const { eligibleKeywordCount, refreshedKeywordCount, failedKeywordCount = 0 } = counters;
  const progress = eligibleKeywordCount > 0 ? `${refreshedKeywordCount}/${eligibleKeywordCount} keywords` : "";
  if (status === "running") {
    if (command?.kind === "stop" || stopRequested) return { text: "Stopping background refresh...", tone: "muted" };
    if (retryAt != null) {
      const time = new Date(retryAt).toLocaleTimeString(undefined, {
        hour: "numeric", minute: "2-digit", second: "2-digit",
      });
      return { text: `Waiting for Apple. Refresh resumes at ${time} (${progress}).`, tone: "muted" };
    }
    return { text: `Refreshing local data in background${progress ? ` (${progress})` : ""}...`, tone: "muted" };
  }
  if (status === "failed") {
    const text = failedKeywordCount > 0
      ? `Refreshed ${progress}. ${failedKeywordCount} failed.`
      : "Background refresh failed.";
    return { text, tone: "error", canRetry: true };
  }
  return null;
}

export function useBackgroundRefresh({
  authStatus, requestReauthentication, onRunCompleted, showError,
}: BackgroundRefreshOptions) {
  const [view, setView] = useState<RefreshView>({ run: null, command: null });
  const current = useRef(view);
  const syncedCompletion = useRef<string | null>(null);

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
    const recovery = sameRun && snapshot.status === "failed" && snapshot.requiresReauthentication
      ? previous.recovery
      : undefined;
    publish({
      ...current.current,
      run: { snapshot, showCompletion, recovery },
    });
  }, [publish]);

  const snapshot = view.run?.snapshot;
  const beginCommand = useStatusPoll(
    "/api/aso/refresh-status",
    !snapshot || snapshot.status === "idle" || snapshot.status === "running" || snapshot.requiresReauthentication,
    REFRESH_STATUS_POLL_MS,
    observeStatus
  );

  const runCommand = useCallback(async (command: RefreshCommand) => {
    const run = current.current.run;
    const snapshot = run?.snapshot;
    if (command.kind === "start") {
      if (snapshot?.status === "running" || blocksKeywordMutations(current.current, authStatus)) return;
    } else {
      if (snapshot?.runId !== command.runId) return;
      if (command.kind === "stop" && (snapshot.status !== "running" || snapshot.stopRequested)) return;
      if (command.kind === "resume" && run?.recovery !== "sign-in") return;
    }

    const finish = beginCommand();
    if (!finish) return;
    publish({
      command,
      run: command.kind === "resume" && run ? { ...run, recovery: "signed-in" } : run,
    });
    try {
      if (command.kind === "stop") {
        const result = await apiWrite<RefreshSnapshot>("POST", "/api/aso/refresh/stop", { runId: command.runId });
        if (result.runId === command.runId && current.current.run?.snapshot.runId === command.runId) {
          observeStatus(result);
        }
      } else {
        const path = command.kind === "resume"
          ? `/api/aso/refresh/start?resumeRunId=${encodeURIComponent(command.runId)}`
          : "/api/aso/refresh/start";
        const result = await apiWrite<RefreshSnapshot>("POST", path, {});
        observeStatus(result, command.kind === "start");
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
  }, [authStatus, beginCommand, observeStatus, publish, showError]);

  useEffect(() => {
    const run = current.current.run;
    if (!run || run.recovery || run.snapshot.status !== "failed" || !run.snapshot.requiresReauthentication) return;
    const { runId } = run.snapshot;
    if (!runId) return;

    publish({ ...current.current, run: { ...run, recovery: "sign-in" } });
    void requestReauthentication().then((succeeded) => {
      const latest = current.current.run;
      if (!latest || latest.snapshot.runId !== runId || latest.recovery !== "sign-in") return;
      if (succeeded) {
        void runCommand({ kind: "resume", runId });
      } else {
        publish({ ...current.current, run: { ...latest, recovery: "unavailable" } });
      }
    });
  }, [view.run, requestReauthentication, runCommand, publish]);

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
  const blockedBySignIn = blocksKeywordMutations(view, authStatus);
  const settledDataKey = snapshot && !running &&
    (snapshot.counters.refreshedKeywordCount > 0 || (snapshot.counters.failedKeywordCount ?? 0) > 0)
    ? runKey(snapshot)
    : null;

  return {
    getBanner: (checkingKeywordSignIn: boolean) => getBanner(view, authStatus, checkingKeywordSignIn, blockedBySignIn),
    blockedBySignIn,
    settingsStatus,
    settingsAction,
    settledDataKey,
    start: () => runCommand({ kind: "start" }),
    stop: () => snapshot?.runId ? runCommand({ kind: "stop", runId: snapshot.runId }) : undefined,
  };
}
