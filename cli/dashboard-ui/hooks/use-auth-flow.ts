import { useCallback, useRef, useState } from "react";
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

type AuthFlowContext = "keyword" | "startup-refresh";
type SignInRequest = {
  operationId: string | null;
  observedOperationIds: Set<string>;
  result: Promise<boolean>;
  complete: (succeeded: boolean) => void;
};

function createSignIn(): SignInRequest {
  let complete!: (succeeded: boolean) => void;
  const result = new Promise<boolean>((resolve) => { complete = resolve; });
  return { operationId: null, observedOperationIds: new Set(), result, complete };
}

function observeOperation(request: SignInRequest, operationId: string | null) {
  request.operationId = operationId;
  if (operationId) request.observedOperationIds.add(operationId);
}

export function useAuthFlow() {
  const [authStatus, setAuthStatus] = useState<DashboardAuthStatus>("idle");
  const [authCanPrompt, setAuthCanPrompt] = useState(true);
  const [authStatusError, setAuthStatusError] = useState("");
  const [isStartingAuth, setIsStartingAuth] = useState(false);
  const [isSubmittingAuthPromptRequest, setIsSubmittingAuthPromptRequest] = useState(false);
  const [isAwaitingAuthPromptAdvance, setIsAwaitingAuthPromptAdvance] = useState(false);
  const shownPromptId = useRef<string | null>(null);
  const signIn = useRef<SignInRequest | null>(null);
  const lastSucceededOperationId = useRef<string | null>(null);
  const [authFlowContext, setAuthFlowContext] = useState<AuthFlowContext | null>(null);
  const [authPendingPrompt, setAuthPendingPrompt] =
    useState<DashboardPrompt | null>(null);
  const isSubmittingAuthPrompt =
    isSubmittingAuthPromptRequest || isAwaitingAuthPromptAdvance;

  const applyAuthState = useCallback((data: DashboardAuthStatusPayload) => {
    const request = signIn.current;
    if (!request) return;
    const superseded = data.status === "idle" || (
      request.operationId !== null && data.operationId !== request.operationId
    );
    if (superseded) {
      data = { ...data, status: "failed", pendingPrompt: null, lastError: "This sign-in was superseded. Try again." };
    } else {
      observeOperation(request, data.operationId ?? null);
    }
    if (data.status === "succeeded") {
      lastSucceededOperationId.current = request.operationId;
      signIn.current = null;
      request.complete(true);
      setAuthFlowContext(null);
    } else if (superseded || (data.status === "failed" && !data.canPrompt)) {
      signIn.current = null;
      request.complete(false);
    }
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

  const beginStatusAction = useStatusPoll(
    "/api/aso/auth/status",
    authStatus === "in_progress",
    500,
    applyAuthState
  );

  const startReauthentication = useCallback(async () => {
    const finish = beginStatusAction();
    if (!finish) return;
    const request = signIn.current ?? createSignIn();
    signIn.current = request;
    request.operationId = null;
    lastSucceededOperationId.current = null;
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
      if (errorCode === "AUTH_IN_PROGRESS") {
        observeOperation(request, error instanceof DashboardApiError ? error.operationId ?? null : null);
        return;
      }
      setAuthStatus("failed");
      setAuthStatusError(
        isAuthFlowErrorCode(errorCode)
          ? authFlowErrorMessage(errorCode)
          : toActionableErrorMessage(error, "Failed to start reauthentication.")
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
        applyAuthState(data);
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
    [applyAuthState, authPendingPrompt, beginStatusAction, isAwaitingAuthPromptAdvance]
  );

  const requestSignIn = useCallback((
    context: AuthFlowContext,
    join = false,
    operationId?: string
  ): Promise<boolean> => {
    const active = signIn.current;
    if (active) {
      if (!operationId || active.operationId === operationId || active.observedOperationIds.has(operationId)) {
        return active.result;
      }
      if (active.operationId) return Promise.resolve(false);
      // The start request can still be pending when a keyword response names its operation.
      return active.result.then((succeeded) => succeeded && active.observedOperationIds.has(operationId));
    }
    if (operationId && operationId === lastSucceededOperationId.current) {
      return Promise.resolve(true);
    }
    if (!join && !authCanPrompt) return Promise.resolve(false);

    const request = createSignIn();
    request.operationId = operationId ?? null;
    signIn.current = request;
    setAuthFlowContext(context);
    if (join) {
      lastSucceededOperationId.current = null;
      setAuthStatus("in_progress");
      setAuthStatusError("");
    } else {
      void startReauthentication();
    }
    return request.result;
  }, [authCanPrompt, startReauthentication]);

  const requestKeywordReauthentication = useCallback((error: unknown) => {
    const errorCode = getDashboardApiErrorCode(error);
    if (!isAuthFlowErrorCode(errorCode)) return;
    return requestSignIn(
      "keyword",
      errorCode === "AUTH_IN_PROGRESS",
      error instanceof DashboardApiError ? error.operationId : undefined
    );
  }, [requestSignIn]);

  const requestStartupRefreshReauthentication = useCallback(() => {
    void requestSignIn("startup-refresh");
  }, [requestSignIn]);

  const authModalOpen = authFlowContext !== null && (
    Boolean(authPendingPrompt) || authStatus === "failed"
  );

  return {
    authModalOpen,
    authStatus,
    authStatusError,
    isStartingAuth,
    isSubmittingAuthPrompt,
    authPendingPrompt,
    requestKeywordReauthentication,
    requestStartupRefreshReauthentication,
    startReauthentication,
    submitAuthPromptResponse,
    authStatusLabel: authStatus === "failed" ? "Reauthentication failed. Try again." : "",
    activeAuthContext: authFlowContext,
    canStartReauth:
      authCanPrompt &&
      !isStartingAuth &&
      !isSubmittingAuthPrompt &&
      authStatus !== "in_progress",
    showReauthButton: authStatus === "failed" && authCanPrompt,
  };
}
