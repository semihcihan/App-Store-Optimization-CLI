import { useEffect, useRef, useState } from "react";
import {
  DashboardApiError,
  SEARCH_ADS_503_MESSAGE,
  apiWrite,
  keywordSkipMessage,
  toActionableErrorMessage,
  type KeywordMutationSelection,
} from "../app-helpers";
import type { KeywordScope } from "./use-keyword-page";

type AddTarget = KeywordScope & {
  keywords: string[];
  inputKeywords: string[];
  removalIds?: Record<string, string | null>;
};

type RetryTarget = KeywordScope & {
  failedCount: number;
  retryResumeId?: string;
};

type KeywordAction =
  | { kind: "add"; target: AddTarget }
  | { kind: "retry"; target: RetryTarget }
  | { kind: "force-refresh"; target: KeywordScope & KeywordMutationSelection };

const ACTION_MESSAGES = {
  add: { progress: "Adding", error: "Failed to add keywords" },
  retry: { progress: "Retrying", error: "Failed to retry failed keywords" },
  "force-refresh": {
    progress: "Force refreshing popularity and difficulty for",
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

export function useKeywordActions(options: KeywordActionOptions) {
  const [actions, setActions] = useState<ActiveAction[]>([]);
  // Claim the slot synchronously, including submissions before React renders again.
  const active = useRef(actions);
  const nextActionId = useRef(0);

  function publish(next: ActiveAction[]) {
    active.current = next;
    setActions(next);
  }

  async function execute(action: Action, original?: KeywordAction): Promise<Feedback> {
    const result = await apiWrite<{
      scope?: KeywordScope;
      searchAdsUnavailable?: boolean;
      skippedCount?: number;
      requestedCount: number;
      retriedCount: number;
      succeededCount: number;
      failedCount: number;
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

    if (action.kind === "force-refresh") {
      const { requestedCount, succeededCount, failedCount, skippedCount } = result;
      const skipped = keywordSkipMessage(skippedCount);
      if (failedCount === 0) {
        return { success: `Force refreshed ${succeededCount} keyword${succeededCount === 1 ? "" : "s"}.${skipped}` };
      }
      const summary = `Force refreshed ${succeededCount} of ${requestedCount} keywords. ${failedCount} failed.${skipped}`;
      return {
        error: result.searchAdsUnavailable ? `${summary} ${SEARCH_ADS_503_MESSAGE} Try again later.` : summary,
      };
    }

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

  async function submit(action: Action) {
    if (active.current.some(({ kind }) => kind === action.kind)) return;
    const id = ++nextActionId.current;
    const label = actionKeywordLabel(action);
    publish([...active.current, { kind: action.kind, label, id, phase: "request" }]);
    options.showFeedback({});

    try {
      let request = action;
      let resuming = false;
      while (true) {
        try {
          const feedback = await execute(request, "target" in action ? action : undefined);
          if (feedback.error || feedback.success) options.showFeedback(feedback);
          return;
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
        options.showFeedback({ error: toActionableErrorMessage(error, ACTION_MESSAGES[action.kind].error) });
      }
    } finally {
      actionStorage(action.kind, null);
      publish(active.current.filter((current) => current.id !== id));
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

  const request = actions.find(({ phase }) => phase !== "sign-in");
  const signIn = actions.find(({ phase }) => phase === "sign-in");
  const retry = actions.find(({ kind }) => kind === "retry");

  return {
    submit,
    addBusy: actions.some(({ kind }) => kind === "add"),
    retryBusy: Boolean(retry),
    retryRunning: Boolean(retry && retry.phase !== "sign-in"),
    forceRefreshBusy: actions.some(({ kind }) => kind === "force-refresh"),
    signingIn: Boolean(signIn),
    requestProgress: request
      ? `${ACTION_MESSAGES[request.kind].progress} ${request.label}...`
      : "",
    signInProgress: signIn ? `Checking Apple session for ${signIn.label}...` : "",
  };
}
