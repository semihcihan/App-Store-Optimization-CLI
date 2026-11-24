import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DashboardPrompt,
  AsoInteractivePromptResponse,
} from "../../shared/aso-interactive-prompts";
import {
  DashboardApiError,
  apiWrite,
  authFlowErrorMessage,
  getDashboardApiErrorCode,
  isAuthFlowErrorCode,
  toActionableErrorMessage,
} from "../app-helpers";
import { useStatusPoll } from "./use-status-poll";

export type DashboardAuthStatus = "idle" | "in_progress" | "failed" | "succeeded";

type DashboardAuthStatusPayload = {
  status: DashboardAuthStatus;
  operationId: string | null;
  updatedAt: string | null;
  lastError: string | null;
  requiresTerminalAction: boolean;
  canPrompt: boolean;
  pendingPrompt: DashboardPrompt | null;
};

export type PendingAddContext = {
  keywords: string[];
};

export type PendingRetryFailedContext = {
  failedCount: number;
};

export type PendingForceRefreshContext = {
  keywordCount: number;
};

type AuthFlowContext =
  | { kind: "add-keywords" }
  | { kind: "retry-failed" }
  | { kind: "force-refresh" }
  | { kind: "startup-refresh" }
  | null;

type UseAuthFlowParams = {
  isAddingKeywords: boolean;
  isRetryingFailedKeywords: boolean;
  isForceRefreshingKeywords: boolean;
};

export function useAuthFlow(params: UseAuthFlowParams) {
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authStatus, setAuthStatus] = useState<DashboardAuthStatus>("idle");
  const [authCanPrompt, setAuthCanPrompt] = useState(true);
  const [authStatusError, setAuthStatusError] = useState("");
  const [isStartingAuth, setIsStartingAuth] = useState(false);
  const [isSubmittingAuthPromptRequest, setIsSubmittingAuthPromptRequest] = useState(false);
  const [isAwaitingAuthPromptAdvance, setIsAwaitingAuthPromptAdvance] = useState(false);
  const shownPromptId = useRef<string | null>(null);
  const expectedOperationId = useRef<string | null>(null);
  const [authFlowContext, setAuthFlowContext] = useState<AuthFlowContext>(null);
  const [pendingAddContext, setPendingAddContextState] =
    useState<PendingAddContext | null>(null);
  const [pendingRetryFailedContext, setPendingRetryFailedContext] =
    useState<PendingRetryFailedContext | null>(null);
  const [pendingForceRefreshContext, setPendingForceRefreshContext] =
    useState<PendingForceRefreshContext | null>(null);
  const [authPendingPrompt, setAuthPendingPrompt] =
    useState<DashboardPrompt | null>(null);
  const isSubmittingAuthPrompt =
    isSubmittingAuthPromptRequest || isAwaitingAuthPromptAdvance;

  const applyAuthState = useCallback((data: DashboardAuthStatusPayload) => {
    expectedOperationId.current = data.status === "in_progress" ? data.operationId ?? null : null;
    setAuthStatus(data.status);
    setAuthCanPrompt(data.canPrompt);
    const prompt = data.pendingPrompt;
    if (data.status !== "in_progress" || prompt) {
      const nextId = prompt?.id ?? null;
      if (shownPromptId.current !== nextId || data.status !== "in_progress") {
        setAuthStatusError(data.status === "failed" ? data.lastError?.trim() || "Reauthentication failed." : "");
        setIsAwaitingAuthPromptAdvance(false);
      }
      shownPromptId.current = nextId;
      setAuthPendingPrompt(prompt ?? null);
    } else {
      setIsAwaitingAuthPromptAdvance(shownPromptId.current !== null);
    }
  }, []);

  const applyPolledStatus = useCallback((data: DashboardAuthStatusPayload) => {
    const expected = expectedOperationId.current;
    if (expected && data.operationId !== expected) {
      applyAuthState({
        ...data,
        status: "failed",
        pendingPrompt: null,
        lastError: "This sign-in was superseded. Try again.",
      });
      return;
    }
    applyAuthState(data);
  }, [applyAuthState]);

  const beginStatusAction = useStatusPoll(
    "/api/aso/auth/status",
    authStatus === "in_progress",
    500,
    applyPolledStatus
  );

  const startReauthentication = useCallback(async () => {
    const finish = beginStatusAction();
    if (!finish) return;
    expectedOperationId.current = null;
    shownPromptId.current = null;
    setAuthPendingPrompt(null);
    setIsAwaitingAuthPromptAdvance(false);
    try {
      setIsStartingAuth(true);
      setAuthStatus("in_progress");
      setAuthStatusError("");
      const data = await apiWrite<DashboardAuthStatusPayload>(
        "POST",
        "/api/aso/auth/start",
        {}
      );
      applyAuthState(data);
    } catch (error) {
      const errorCode = getDashboardApiErrorCode(error);
      if (isAuthFlowErrorCode(errorCode)) {
        setAuthStatusError(authFlowErrorMessage(errorCode));
        if (errorCode === "AUTH_IN_PROGRESS") {
          expectedOperationId.current = error instanceof DashboardApiError ? error.operationId ?? null : null;
          setAuthStatus("in_progress");
          return;
        }
        return;
      }
      setAuthStatus("failed");
      setAuthStatusError(
        toActionableErrorMessage(error, "Failed to start reauthentication.")
      );
    } finally {
      setIsStartingAuth(false);
      finish();
    }
  }, [applyAuthState, beginStatusAction]);

  const submitAuthPromptResponse = useCallback(
    async (response: AsoInteractivePromptResponse) => {
      const prompt = authPendingPrompt;
      if (!prompt || isAwaitingAuthPromptAdvance) return;
      const finish = beginStatusAction();
      if (!finish) return;
      try {
        setIsSubmittingAuthPromptRequest(true);
        setAuthStatusError("");
        const data = await apiWrite<DashboardAuthStatusPayload>(
          "POST",
          "/api/aso/auth/respond",
          { ...response, promptId: prompt.id }
        );
        applyPolledStatus(data);
      } catch (error) {
        if (getDashboardApiErrorCode(error) === "PROMPT_CHANGED") {
          setIsAwaitingAuthPromptAdvance(true);
        }
        setAuthStatusError(toActionableErrorMessage(error, "Failed to submit authentication step."));
      } finally {
        setIsSubmittingAuthPromptRequest(false);
        finish();
      }
    },
    [applyPolledStatus, authPendingPrompt, beginStatusAction, isAwaitingAuthPromptAdvance]
  );

  const setPendingAddContext = useCallback((next: PendingAddContext | null) => {
    setPendingAddContextState(next);
  }, []);

  const openAuthModalForPendingAdd = useCallback(
    (error: unknown, keywords: string[]): boolean => {
      const errorCode = getDashboardApiErrorCode(error);
      if (!isAuthFlowErrorCode(errorCode)) return false;
      setAuthFlowContext({ kind: "add-keywords" });
      setPendingRetryFailedContext(null);
      setPendingForceRefreshContext(null);
      setPendingAddContextState({ keywords });
      if (errorCode === "AUTH_IN_PROGRESS") {
        const id = error instanceof DashboardApiError ? error.operationId : undefined;
        if (id && !expectedOperationId.current) expectedOperationId.current = id;
        setAuthStatus("in_progress");
      } else {
        setAuthStatus((current) => current === "in_progress" ? current : "idle");
      }
      setAuthStatusError("");
      return true;
    },
    []
  );

  const openAuthModalForRetryFailed = useCallback(
    (error: unknown, failedCount: number): boolean => {
      const errorCode = getDashboardApiErrorCode(error);
      if (!isAuthFlowErrorCode(errorCode)) return false;
      const normalizedFailedCount = Math.max(0, Math.floor(failedCount));
      setAuthFlowContext({ kind: "retry-failed" });
      setPendingAddContextState(null);
      setPendingForceRefreshContext(null);
      setPendingRetryFailedContext({ failedCount: normalizedFailedCount });
      if (errorCode === "AUTH_IN_PROGRESS") {
        const id = error instanceof DashboardApiError ? error.operationId : undefined;
        if (id && !expectedOperationId.current) expectedOperationId.current = id;
        setAuthStatus("in_progress");
      } else {
        setAuthStatus((current) => current === "in_progress" ? current : "idle");
      }
      setAuthStatusError("");
      return true;
    },
    []
  );

  const openAuthModalForForceRefresh = useCallback(
    (error: unknown, keywordCount: number): boolean => {
      const errorCode = getDashboardApiErrorCode(error);
      if (!isAuthFlowErrorCode(errorCode)) return false;
      setAuthFlowContext({ kind: "force-refresh" });
      setPendingAddContextState(null);
      setPendingRetryFailedContext(null);
      setPendingForceRefreshContext({
        keywordCount: Math.max(0, Math.floor(keywordCount)),
      });
      if (errorCode === "AUTH_IN_PROGRESS") {
        const id = error instanceof DashboardApiError ? error.operationId : undefined;
        if (id && !expectedOperationId.current) expectedOperationId.current = id;
        setAuthStatus("in_progress");
      } else {
        setAuthStatus((current) => current === "in_progress" ? current : "idle");
      }
      setAuthStatusError("");
      return true;
    },
    []
  );

  const requestStartupRefreshReauthentication = useCallback(() => {
    setAuthFlowContext((current) => current ?? { kind: "startup-refresh" });
    if (!authCanPrompt || isStartingAuth || isSubmittingAuthPrompt) return;
    if (authStatus === "in_progress") return;
    void startReauthentication();
  }, [
    authCanPrompt,
    authStatus,
    isStartingAuth,
    isSubmittingAuthPrompt,
    startReauthentication,
  ]);

  useEffect(() => {
    if (
      !pendingAddContext &&
      !pendingRetryFailedContext &&
      !pendingForceRefreshContext
    ) {
      return;
    }
    if (authStatus !== "idle") return;
    if (!authCanPrompt) return;
    if (isStartingAuth || isSubmittingAuthPrompt) return;
    void startReauthentication();
  }, [
    authFlowContext,
    pendingAddContext,
    pendingRetryFailedContext,
    pendingForceRefreshContext,
    authStatus,
    authCanPrompt,
    isStartingAuth,
    isSubmittingAuthPrompt,
    startReauthentication,
  ]);

  useEffect(() => {
    if (!authFlowContext) {
      setAuthModalOpen(false);
      return;
    }
    setAuthModalOpen(Boolean(authPendingPrompt) || authStatus === "failed");
  }, [authFlowContext, authPendingPrompt, authStatus]);

  useEffect(() => {
    if (authStatus !== "succeeded") return;
    setPendingAddContextState(null);
    setPendingRetryFailedContext(null);
    setPendingForceRefreshContext(null);
    setAuthFlowContext(null);
  }, [authStatus]);

  const pendingAddKeywordCount = pendingAddContext?.keywords.length ?? 0;
  const pendingRetryFailedCount = pendingRetryFailedContext?.failedCount ?? 0;
  const pendingForceRefreshCount = pendingForceRefreshContext?.keywordCount ?? 0;
  const isAuthHandoffLoading =
    isStartingAuth ||
    isSubmittingAuthPrompt ||
    authStatus === "idle" ||
    authStatus === "in_progress" ||
    authStatus === "succeeded";
  const isAddKeywordsAuthBusy = Boolean(
    pendingAddContext && !authModalOpen && isAuthHandoffLoading
  );
  const isRetryFailedAuthBusy = Boolean(
    pendingRetryFailedContext && !authModalOpen && isAuthHandoffLoading
  );
  const isForceRefreshAuthBusy = Boolean(
    pendingForceRefreshContext && !authModalOpen && isAuthHandoffLoading
  );
  const showAddAuthLoadingText =
    isAddKeywordsAuthBusy && !params.isAddingKeywords;
  const showRetryFailedAuthLoadingText =
    isRetryFailedAuthBusy && !params.isRetryingFailedKeywords;
  const showForceRefreshAuthLoadingText =
    isForceRefreshAuthBusy && !params.isForceRefreshingKeywords;
  const authCheckLoadingText =
    showAddAuthLoadingText
      ? `Checking Apple session for ${pendingAddKeywordCount} keyword${pendingAddKeywordCount === 1 ? "" : "s"}...`
      : showRetryFailedAuthLoadingText
        ? `Checking Apple session for ${pendingRetryFailedCount} failed keyword${pendingRetryFailedCount === 1 ? "" : "s"}...`
        : showForceRefreshAuthLoadingText
          ? `Checking Apple session for ${pendingForceRefreshCount} keyword${pendingForceRefreshCount === 1 ? "" : "s"}...`
          : "";

  const authStatusLabel = useMemo(() => {
    if (authStatus === "failed") {
      return "Reauthentication failed. Try again.";
    }
    return "";
  }, [authStatus]);

  return {
    authModalOpen,
    authStatus,
    authCanPrompt,
    authStatusError,
    isStartingAuth,
    isSubmittingAuthPrompt,
    authPendingPrompt,
    pendingAddContext,
    setPendingAddContext,
    openAuthModalForPendingAdd,
    openAuthModalForRetryFailed,
    openAuthModalForForceRefresh,
    requestStartupRefreshReauthentication,
    startReauthentication,
    submitAuthPromptResponse,
    authCheckLoadingText,
    isAddKeywordsAuthBusy,
    isRetryFailedAuthBusy,
    isForceRefreshAuthBusy,
    authStatusLabel,
    activeAuthContext: authFlowContext?.kind ?? null,
    canStartReauth:
      authCanPrompt &&
      !isStartingAuth &&
      !isSubmittingAuthPrompt &&
      authStatus !== "in_progress",
    showReauthButton: authStatus === "failed" && authCanPrompt,
  };
}
