import { useRef, useState } from "react";
import {
  DashboardApiError,
  SEARCH_ADS_503_MESSAGE,
  apiWrite,
  keywordSkipMessage,
  toActionableErrorMessage,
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
  | { kind: "retry"; target: RetryTarget };

type ActiveAction = KeywordAction & {
  id: number;
  phase: "request" | "sign-in" | "resume";
};

type Feedback = { error?: string; success?: string };

type KeywordActionOptions = {
  requestReauthentication: (error: unknown) => Promise<boolean> | undefined;
  openSetupForAccessError: (error: unknown) => boolean;
  refreshKeywords: (scope: KeywordScope) => Promise<unknown>;
  reloadApps: () => Promise<unknown>;
  clearSubmittedInput: (keywords: string[]) => void;
  showFeedback: (feedback: Feedback) => void;
};

function actionKeywordLabel(action: KeywordAction): string {
  const count = action.kind === "add" ? action.target.keywords.length : action.target.failedCount;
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
  return { ...action, target: { ...action.target, retryResumeId: error.retryResumeId } };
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

  async function execute(action: KeywordAction): Promise<Feedback> {
    if (action.kind === "add") {
      const { inputKeywords, ...request } = action.target;
      const result = await apiWrite<{ searchAdsUnavailable?: boolean; skippedCount?: number }>(
        "POST", "/api/aso/keywords", request
      );
      options.clearSubmittedInput(inputKeywords);
      await options.refreshKeywords(request);
      await options.reloadApps();
      return {
        success: keywordSkipMessage(result?.skippedCount).trim(),
        error: result?.searchAdsUnavailable
          ? `${SEARCH_ADS_503_MESSAGE} Try again later with Refresh failed keywords.`
          : undefined,
      };
    }

    const { failedCount, ...request } = action.target;
    const result = await apiWrite<{
      retriedCount: number;
      succeededCount: number;
      failedCount: number;
      skippedCount?: number;
      searchAdsUnavailable?: boolean;
    }>("POST", "/api/aso/keywords/retry-failed", request);
    await options.refreshKeywords(request);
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

  async function submit(action: KeywordAction) {
    if (active.current.some(({ kind, phase }) => kind === action.kind || phase === "sign-in")) return;
    const id = ++nextActionId.current;
    publish([...active.current, { ...action, id, phase: "request" }]);
    options.showFeedback({});

    try {
      let feedback: Feedback;
      try {
        feedback = await execute(action);
      } catch (error) {
        const signIn = options.requestReauthentication(error);
        if (!signIn) throw error;
        const resume = withResumeDetails(action, error);
        publish(active.current.map((current) => (
          current.id === id ? { ...resume, id, phase: "sign-in" } : current
        )));
        if (!(await signIn)) throw error;
        publish(active.current.map((current) => (
          current.id === id ? { ...current, phase: "resume" } : current
        )));
        feedback = await execute(resume);
      }
      if (feedback.error || feedback.success) options.showFeedback(feedback);
    } catch (error) {
      if (!options.openSetupForAccessError(error)) {
        options.showFeedback({ error: toActionableErrorMessage(
          error, action.kind === "add" ? "Failed to add keywords" : "Failed to retry failed keywords"
        ) });
      }
    } finally {
      publish(active.current.filter((current) => current.id !== id));
    }
  }

  const request = actions.find(({ phase }) => phase !== "sign-in");
  const signIn = actions.find(({ phase }) => phase === "sign-in");
  const retry = actions.find(({ kind }) => kind === "retry");

  return {
    submit,
    addBusy: actions.some(({ kind }) => kind === "add"),
    retryBusy: Boolean(retry),
    retryRunning: Boolean(retry && retry.phase !== "sign-in"),
    signingIn: Boolean(signIn),
    requestProgress: request
      ? `${request.kind === "add" ? "Adding" : "Retrying"} ${actionKeywordLabel(request)}...`
      : "",
    signInProgress: signIn ? `Checking Apple session for ${actionKeywordLabel(signIn)}...` : "",
  };
}
