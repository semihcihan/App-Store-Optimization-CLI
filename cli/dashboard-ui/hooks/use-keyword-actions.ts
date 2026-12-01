import { useEffect, useRef, useState } from "react";
import {
  DashboardApiError,
  SEARCH_ADS_503_MESSAGE,
  apiWrite,
  keywordSkipMessage,
  toActionableErrorMessage,
  type KeywordMutationSelection,
} from "../app-helpers";
import { keywordRecordKey, type KeywordScope } from "./use-keyword-page";

type AddTarget = KeywordScope & {
  keywords: string[];
  inputKeywords: string[];
  removalIds?: Record<string, string | null>;
};

type RetryTarget = KeywordScope & {
  failedCount: number;
  retryResumeId?: string;
};

type ForceRefreshTarget = KeywordScope & KeywordMutationSelection;
type ForceRefreshAction = { kind: "force-refresh"; target: ForceRefreshTarget };

type KeywordAction =
  | { kind: "add"; target: AddTarget }
  | { kind: "retry"; target: RetryTarget }
  | ForceRefreshAction;

const ACTION_MESSAGES = {
  add: { progress: "Adding", error: "Failed to add keywords" },
  retry: { progress: "Retrying", error: "Failed to retry failed keywords" },
  "force-refresh": {
    progress: "Force refreshing",
    error: "Failed to force refresh keywords",
  },
};

type ResumedAction = { kind: KeywordAction["kind"]; actionResumeId: string; operationId?: string };
type Action = KeywordAction | ResumedAction;
type ActiveAction = {
  kind: Action["kind"];
  label: string;
  id: number;
  phase: "request" | "sign-in" | "resume";
};

type Feedback = { error?: string; success?: string };
type ForceRefreshResult = {
  requestedCount: number;
  succeededCount: number;
  failedCount: number;
  skippedCount?: number;
  searchAdsUnavailable?: boolean;
};
type ForceRefreshRun = {
  current?: ForceRefreshTarget;
  queued: ForceRefreshAction[];
};

type KeywordActionOptions = {
  requestReauthentication: (error: unknown) => Promise<boolean> | undefined;
  dismissSupersededSignIn: (operationId: string) => void;
  openSetupForAccessError: (error: unknown) => boolean;
  refreshKeywords: (scope: KeywordScope) => Promise<unknown>;
  reloadApps: () => Promise<unknown>;
  clearSubmittedInput: (keywords: string[]) => void;
  showFeedback: (feedback: Feedback) => void;
};

function actionKeywordLabel(action: Action): string {
  if ("actionResumeId" in action) return "keywords";
  const count = action.kind === "retry" ? action.target.failedCount : action.target.keywords.length;
  const failed = action.kind === "retry" ? "failed " : "";
  return `${count} ${failed}keyword${count === 1 ? "" : "s"}`;
}

function withResumeDetails(action: KeywordAction, error: unknown): KeywordAction {
  if (!(error instanceof DashboardApiError)) return action;
  if (action.kind === "add") {
    return {
      ...action,
      target: { ...action.target, removalIds: error.removalIds ?? action.target.removalIds },
    };
  }
  if (action.kind === "retry") {
    return { ...action, target: { ...action.target, retryResumeId: error.retryResumeId } };
  }
  return action;
}

const ACTION_PATHS = {
  add: "/api/aso/keywords",
  retry: "/api/aso/keywords/retry-failed",
  "force-refresh": "/api/aso/keywords/force-refresh",
};

function actionStorage(kind: Action["kind"], id?: string | null): string | null {
  try {
    const key = `aso-pending-keyword-action:${kind}`;
    if (id === null) sessionStorage.removeItem(key);
    else if (id !== undefined) sessionStorage.setItem(key, id);
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function actionRequest(action: Action) {
  if ("actionResumeId" in action) return { actionResumeId: action.actionResumeId };
  if (action.kind === "add") {
    const { inputKeywords: _, ...request } = action.target;
    return request;
  }
  if (action.kind === "retry") {
    const { failedCount: _, ...request } = action.target;
    return request;
  }
  return action.target;
}

function forceRefreshKeywordKey(target: ForceRefreshTarget, keyword: string) {
  return keywordRecordKey(target, keyword, target.associationIds?.[keyword]);
}

function forceRefreshFeedback(result: ForceRefreshResult, requestError?: string): Feedback {
  const { requestedCount, succeededCount, failedCount, skippedCount, searchAdsUnavailable } = result;
  const skipped = keywordSkipMessage(skippedCount);
  if (failedCount === 0) {
    return { success: `Force refreshed ${succeededCount} keyword${succeededCount === 1 ? "" : "s"}.${skipped}` };
  }
  const summary = `Force refreshed ${succeededCount} of ${requestedCount} keywords. ${failedCount} failed.${skipped}`;
  const detail = searchAdsUnavailable ? `${SEARCH_ADS_503_MESSAGE} Try again later.` : requestError;
  return { error: detail ? `${summary} ${detail}` : summary };
}

export function useKeywordActions(options: KeywordActionOptions) {
  const [actions, setActions] = useState<ActiveAction[]>([]);
  const [queuedForceKeywordCount, setQueuedForceKeywordCount] = useState(0);
  // Claim the slot synchronously, including submissions before React renders again.
  const active = useRef(actions);
  const forceRefreshRun = useRef<ForceRefreshRun | null>(null);
  const nextActionId = useRef(0);

  function publish(next: ActiveAction[]) {
    active.current = next;
    setActions(next);
  }

  async function execute(action: Action, original?: KeywordAction): Promise<Feedback | ForceRefreshResult> {
    const result = await apiWrite<ForceRefreshResult & {
      scope?: KeywordScope;
      retriedCount: number;
    }>("POST", ACTION_PATHS[action.kind], actionRequest(action));
    if ("actionResumeId" in action && action.operationId) {
      options.dismissSupersededSignIn(action.operationId);
    }
    const source = "target" in action ? action : original;
    const scope = result?.scope ?? source?.target;

    if (source?.kind === "add") options.clearSubmittedInput(source.target.inputKeywords);
    if (scope) await options.refreshKeywords(scope);
    if (action.kind === "add") {
      await options.reloadApps();
      return {
        success: keywordSkipMessage(result?.skippedCount).trim(),
        error: result?.searchAdsUnavailable
          ? `${SEARCH_ADS_503_MESSAGE} Try again later with Refresh failed keywords.`
          : undefined,
      };
    }

    if (action.kind === "force-refresh") return result;

    const retriedLabel = `Retried ${result.retriedCount} failed keyword${result.retriedCount === 1 ? "" : "s"}`;
    const skipped = result.skippedCount
      ? ` Skipped ${result.skippedCount} keyword${result.skippedCount === 1 ? "" : "s"} that changed or already recovered.`
      : "";
    if (result.retriedCount === 0) return { success: "The keyword list has been refreshed." };
    if (result.failedCount === 0) return { success: `${retriedLabel}: ${result.succeededCount} succeeded.${skipped}` };
    const summary = `${retriedLabel}: ${result.succeededCount} succeeded, ${result.failedCount} still failed.${skipped}`;
    if (result.searchAdsUnavailable) return { error: `${summary} ${SEARCH_ADS_503_MESSAGE} Try again later.` };
    if (result.succeededCount === 0) {
      return { error: `${retriedLabel}: none succeeded, ${result.failedCount} still failed.${skipped}` };
    }
    return { success: summary };
  }

  async function runAction(action: Action) {
    const id = ++nextActionId.current;
    const label = actionKeywordLabel(action);
    publish([...active.current, { kind: action.kind, label, id, phase: "request" }]);

    try {
      let request = action;
      let resuming = false;
      while (true) {
        try {
          return await execute(request, "target" in action ? action : undefined);
        } catch (error) {
          const apiError = error instanceof DashboardApiError ? error : undefined;
          const ref = apiError?.actionResumeId;
          if (resuming && !ref) throw error;
          const signIn = options.requestReauthentication(error);
          if (!signIn) throw error;
          if (ref) actionStorage(action.kind, ref);
          request = ref ? { kind: action.kind, actionResumeId: ref, operationId: apiError?.operationId }
            : "target" in action ? withResumeDetails(action, error) : action;
          resuming = true;
          publish(active.current.map((current) => (
            current.id === id ? { ...current, phase: "sign-in" } : current
          )));
          if (!(await signIn) && !ref) throw error;
          publish(active.current.map((current) => (
            current.id === id ? { ...current, phase: "resume" } : current
          )));
        }
      }
    } catch (error) {
      if (!options.openSetupForAccessError(error)) {
        return { error: toActionableErrorMessage(error, ACTION_MESSAGES[action.kind].error) };
      }
    } finally {
      actionStorage(action.kind, null);
      publish(active.current.filter((current) => current.id !== id));
    }
  }

  function updateQueuedCount(run: ForceRefreshRun) {
    setQueuedForceKeywordCount(run.queued.reduce((count, { target }) => count + target.keywords.length, 0));
  }

  async function submit(action: Action) {
    if (action.kind !== "force-refresh") {
      if (active.current.some(({ kind }) => kind === action.kind)) return;
      options.showFeedback({});
      const feedback = await runAction(action);
      if (feedback && !("requestedCount" in feedback) && (feedback.error || feedback.success)) {
        options.showFeedback(feedback);
      }
      return;
    }

    const running = forceRefreshRun.current;
    if (running) {
      if (!("target" in action)) return;
      const { target } = action;
      const scheduled = running.queued.map(({ target }) => target);
      if (running.current) scheduled.push(running.current);
      const covered = new Set(scheduled.flatMap((selection) =>
        selection.keywords.map((keyword) => forceRefreshKeywordKey(selection, keyword))
      ));
      const keywords = target.keywords.filter((keyword) => !covered.has(forceRefreshKeywordKey(target, keyword)));
      if (keywords.length === 0) return;
      const associationIds = target.associationIds && Object.fromEntries(
        Object.entries(target.associationIds).filter(([keyword]) => keywords.includes(keyword))
      );
      running.queued.push({ kind: "force-refresh", target: { ...target, keywords, associationIds } });
      updateQueuedCount(running);
      return;
    }

    const run: ForceRefreshRun = { queued: [] };
    forceRefreshRun.current = run;
    options.showFeedback({});
    const totals = { requestedCount: 0, succeededCount: 0, failedCount: 0, skippedCount: 0, searchAdsUnavailable: false };
    let sawResult = false;
    let requestError: string | undefined;
    let next: typeof action | undefined = action;
    try {
      while (next) {
        run.current = "target" in next ? next.target : undefined;
        const outcome = await runAction(next);
        if (outcome && "requestedCount" in outcome) {
          sawResult = true;
          totals.requestedCount += outcome.requestedCount;
          totals.succeededCount += outcome.succeededCount;
          totals.failedCount += outcome.failedCount;
          totals.skippedCount += outcome.skippedCount ?? 0;
          totals.searchAdsUnavailable ||= outcome.searchAdsUnavailable === true;
        } else {
          const count = run.current?.keywords.length ?? 0;
          totals.requestedCount += count;
          totals.failedCount += count;
          requestError ??= outcome?.error;
        }
        next = run.queued.shift();
        updateQueuedCount(run);
      }
      if (sawResult) options.showFeedback(forceRefreshFeedback(totals, requestError));
      else if (requestError) options.showFeedback({ error: requestError });
    } finally {
      forceRefreshRun.current = null;
    }
  }

  const restore = useRef<() => void>(() => {
    for (const kind of Object.keys(ACTION_PATHS) as Action["kind"][]) {
      const actionResumeId = actionStorage(kind);
      if (actionResumeId) void submit({ kind, actionResumeId });
    }
  });
  useEffect(() => {
    restore.current();
    restore.current = () => {};
  }, []);

  const visibleActions = queuedForceKeywordCount > 0
    ? actions.filter(({ kind }) => kind === "force-refresh")
    : actions;
  const request = visibleActions.find(({ phase }) => phase !== "sign-in");
  const signIn = visibleActions.find(({ phase }) => phase === "sign-in");
  const retry = actions.find(({ kind }) => kind === "retry");
  const queuedProgress = queuedForceKeywordCount > 0 ? ` · ${queuedForceKeywordCount} queued` : "";
  const requestEnd = queuedProgress || (request?.kind === "force-refresh" ? "" : "...");

  return {
    submit,
    addBusy: actions.some(({ kind }) => kind === "add"),
    retryBusy: Boolean(retry),
    retryRunning: Boolean(retry && retry.phase !== "sign-in"),
    forceRefreshBusy: actions.some(({ kind }) => kind === "force-refresh"),
    signingIn: Boolean(signIn),
    requestProgress: request
      ? `${ACTION_MESSAGES[request.kind].progress} ${request.label}${requestEnd}`
      : "",
    signInProgress: signIn ? `Checking Apple session for ${signIn.label}${queuedProgress || "..."}` : "",
  };
}
