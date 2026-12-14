import { useEffect, useRef, useState } from "react";
import { normalizeKeyword } from "../../domain/keywords/policy";
import { statusForDashboardErrorCode, type DashboardUserSafeError } from "../../domain/errors/dashboard-errors";
import { ASO_MAX_KEYWORDS } from "../../shared/aso-keyword-limits";
import {
  DashboardApiError,
  SEARCH_ADS_503_MESSAGE,
  apiWrite,
  keywordSkipMessage,
  toActionableErrorMessage,
  type KeywordMutationSelection,
} from "../app-helpers";
import { keywordRecordKey, type KeywordScope } from "./use-keyword-page";
import type { Feedback, StatusMessage } from "../components/status-banners";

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
type ForceRefreshAction = { kind: "force-refresh" } & (
  { target: ForceRefreshTarget } | { selections: ForceRefreshTarget[] }
);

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

type ResumedAction = {
  kind: KeywordAction["kind"]; actionResumeId: string; operationId?: string;
  selections?: ForceRefreshTarget[];
};
type Action = KeywordAction | ResumedAction;
type ActiveAction = {
  kind: Action["kind"];
  label: string;
  id: number;
  phase: "request" | "sign-in" | "resume";
};

type ForceRefreshResult = {
  requestedCount: number;
  succeededCount: number;
  failedCount: number;
  skippedCount?: number;
  searchAdsUnavailable?: boolean;
  batchError?: DashboardUserSafeError;
};
type ForceRefreshRun = {
  current: ForceRefreshTarget[];
  queued: ForceRefreshTarget[];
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
  if (action.kind === "force-refresh") {
    const count = forceRefreshKeywordCount(forceRefreshTargets(action));
    return count ? `${count} keyword${count === 1 ? "" : "s"}` : "keywords";
  }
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

function actionStorage(kind: Action["kind"], reference?: ResumedAction | null): ResumedAction | null {
  try {
    const key = `aso-pending-keyword-action:${kind}`;
    if (reference === null) sessionStorage.removeItem(key);
    else if (reference !== undefined) {
      sessionStorage.setItem(key, kind === "force-refresh" ? JSON.stringify(reference) : reference.actionResumeId);
    }
    const saved = sessionStorage.getItem(key);
    if (!saved) return null;
    if (!saved.startsWith("{")) return { kind, actionResumeId: saved };
    const parsed = JSON.parse(saved) as ResumedAction;
    return typeof parsed.actionResumeId === "string" ? { ...parsed, kind } : null;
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
  if ("selections" in action) return { selections: action.selections };
  return action.target;
}

function forceRefreshKeywordKey(target: ForceRefreshTarget, keyword: string) {
  return keywordRecordKey(target, keyword, target.associationIds?.[keyword]);
}

function forceRefreshTargets(action: Action): ForceRefreshTarget[] {
  if (action.kind !== "force-refresh") return [];
  return "target" in action ? [action.target] : action.selections ?? [];
}

function forceRefreshKeywordCount(targets: ForceRefreshTarget[]): number {
  return new Set(targets.flatMap(({ country, keywords }) =>
    keywords.map((keyword) => JSON.stringify([country, normalizeKeyword(keyword)]))
  )).size;
}

function selectForceRefreshKeywords(target: ForceRefreshTarget, keywords: string[]): ForceRefreshTarget {
  if (keywords.length === target.keywords.length) return target;
  const included = new Set(keywords);
  const associationIds = target.associationIds && Object.fromEntries(
    Object.entries(target.associationIds).filter(([keyword]) => included.has(keyword))
  );
  return { ...target, keywords, associationIds };
}

function takeForceRefreshBatch(run: ForceRefreshRun): ForceRefreshAction | undefined {
  const first = run.queued[0];
  if (!first) return;

  const batch = new Set<string>();
  for (const { country, keywords } of run.queued) {
    if (country !== first.country) continue;
    for (const keyword of keywords) {
      batch.add(normalizeKeyword(keyword));
      if (batch.size === ASO_MAX_KEYWORDS) break;
    }
    if (batch.size === ASO_MAX_KEYWORDS) break;
  }

  const selections: ForceRefreshTarget[] = [];
  const waiting: ForceRefreshTarget[] = [];
  for (const target of run.queued) {
    if (target.country !== first.country) {
      waiting.push(target);
      continue;
    }
    // Include every original association for the terms in this batch, even across apps.
    const selected: string[] = [];
    const remaining: string[] = [];
    for (const keyword of target.keywords) {
      (batch.has(normalizeKeyword(keyword)) ? selected : remaining).push(keyword);
    }
    if (selected.length) selections.push(selectForceRefreshKeywords(target, selected));
    if (remaining.length) waiting.push(selectForceRefreshKeywords(target, remaining));
  }
  run.queued = waiting;
  return { kind: "force-refresh", selections };
}

function forceRefreshFeedback(result: ForceRefreshResult, requestError?: string): Feedback {
  const { requestedCount, succeededCount, failedCount, skippedCount, searchAdsUnavailable } = result;
  const skipped = keywordSkipMessage(skippedCount).trim();
  const detail = requestError ?? (searchAdsUnavailable ? `${SEARCH_ADS_503_MESSAGE} Try again later.` : undefined);
  const summary = failedCount
    ? `Force refreshed ${succeededCount} of ${requestedCount} keywords.`
    : `Force refreshed ${succeededCount} keyword${succeededCount === 1 ? "" : "s"}.`;
  if (!failedCount && !skipped && !detail) return { success: summary };
  if (failedCount && !succeededCount && !skipped) {
    return { error: [summary, `${failedCount} failed.`, detail].filter(Boolean).join(" ") };
  }
  const message: StatusMessage = [{ tone: succeededCount ? "success" : "neutral", text: summary }];
  if (failedCount) message.push({ tone: "error", text: `${failedCount} failed.` });
  if (skipped) message.push({ tone: "neutral", text: skipped });
  if (detail) message.push({ tone: "error", text: detail });
  return failedCount || detail ? { error: message } : { success: message };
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

  async function execute(action: Action, original: Action): Promise<Feedback | ForceRefreshResult> {
    const result = await apiWrite<ForceRefreshResult & {
      scope?: KeywordScope;
      retriedCount: number;
    }>("POST", ACTION_PATHS[action.kind], actionRequest(action));
    if ("actionResumeId" in action && action.operationId) {
      options.dismissSupersededSignIn(action.operationId);
    }
    if (action.kind === "force-refresh") {
      const scopes = new Map(forceRefreshTargets(original).map(({ country, appId, instanceId }) => [
        JSON.stringify([country, appId, instanceId]), { country, appId, instanceId },
      ]));
      if (scopes.size > 0) {
        for (const scope of scopes.values()) await options.refreshKeywords(scope);
      } else if (result.scope) {
        await options.refreshKeywords(result.scope);
      }
      if (result.batchError?.errorCode === "PRIMARY_APP_ID_RECONFIGURE_REQUIRED") {
        const { errorCode, message } = result.batchError;
        options.openSetupForAccessError(new DashboardApiError(message, statusForDashboardErrorCode(errorCode), errorCode));
      }
      return result;
    }
    const source = "target" in original ? original : undefined;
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

    const retriedLabel = `Retried ${result.retriedCount} failed keyword${result.retriedCount === 1 ? "" : "s"}`;
    const skipped = result.skippedCount
      ? `Skipped ${result.skippedCount} keyword${result.skippedCount === 1 ? "" : "s"} that changed or already recovered.`
      : "";
    if (result.retriedCount === 0) return { success: "The keyword list has been refreshed." };
    const { succeededCount, failedCount } = result;
    const detail = result.searchAdsUnavailable ? `${SEARCH_ADS_503_MESSAGE} Try again later.` : "";
    if (!failedCount && !skipped) return { success: `${retriedLabel}: ${succeededCount} succeeded.` };
    if (!succeededCount && !skipped && !detail) {
      return { error: `${retriedLabel}: none succeeded, ${failedCount} still failed.` };
    }
    const message: StatusMessage = [{ tone: "neutral", text: `${retriedLabel}:` }];
    if (succeededCount) message.push({ tone: "success", text: `${succeededCount} succeeded${failedCount ? "," : "."}` });
    if (failedCount) message.push({ tone: "error", text: `${failedCount} still failed.` });
    if (skipped) message.push({ tone: "neutral", text: skipped });
    if (detail) message.push({ tone: "error", text: detail });
    return failedCount ? { error: message } : { success: message };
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
          return await execute(request, action);
        } catch (error) {
          const apiError = error instanceof DashboardApiError ? error : undefined;
          const ref = apiError?.actionResumeId;
          if (resuming && !ref) throw error;
          const signIn = options.requestReauthentication(error);
          if (!signIn) throw error;
          if (ref) {
            const selections = action.kind === "force-refresh" ? forceRefreshTargets(action) : undefined;
            request = { kind: action.kind, actionResumeId: ref, operationId: apiError?.operationId, selections };
            actionStorage(action.kind, request);
          } else {
            request = "target" in action ? withResumeDetails(action, error) : action;
          }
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
      const scheduled = [...running.current, ...running.queued];
      const covered = new Set(scheduled.flatMap((selection) =>
        selection.keywords.map((keyword) => forceRefreshKeywordKey(selection, keyword))
      ));
      const keywords = target.keywords.filter((keyword) => !covered.has(forceRefreshKeywordKey(target, keyword)));
      if (keywords.length === 0) return;
      running.queued.push(selectForceRefreshKeywords(target, keywords));
      setQueuedForceKeywordCount(forceRefreshKeywordCount(running.queued));
      return;
    }

    const run: ForceRefreshRun = { current: [], queued: [] };
    forceRefreshRun.current = run;
    options.showFeedback({});
    const totals = { requestedCount: 0, succeededCount: 0, failedCount: 0, skippedCount: 0, searchAdsUnavailable: false };
    let sawResult = false;
    let attemptedBatches = 0;
    let requestError: string | undefined;
    let next: typeof action | undefined = action;
    try {
      while (next) {
        run.current = forceRefreshTargets(next);
        attemptedBatches++;
        const outcome = await runAction(next);
        if (outcome && "requestedCount" in outcome) {
          sawResult = true;
          totals.requestedCount += outcome.requestedCount;
          totals.succeededCount += outcome.succeededCount;
          totals.failedCount += outcome.failedCount;
          totals.skippedCount += outcome.skippedCount ?? 0;
          totals.searchAdsUnavailable ||= outcome.searchAdsUnavailable === true;
          requestError ??= outcome.batchError?.message;
        } else {
          const count = forceRefreshKeywordCount(run.current);
          totals.requestedCount += count;
          totals.failedCount += count;
          if (typeof outcome?.error === "string") requestError ??= outcome.error;
        }
        next = takeForceRefreshBatch(run);
        setQueuedForceKeywordCount(forceRefreshKeywordCount(run.queued));
      }
      if (sawResult || (attemptedBatches > 1 && requestError)) options.showFeedback(forceRefreshFeedback(totals, requestError));
      else if (requestError) options.showFeedback({ error: requestError });
    } finally {
      forceRefreshRun.current = null;
    }
  }

  const restore = useRef<() => void>(() => {
    for (const kind of Object.keys(ACTION_PATHS) as Action["kind"][]) {
      const reference = actionStorage(kind);
      if (reference) void submit(reference);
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
