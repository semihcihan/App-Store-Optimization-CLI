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

type SignInRequest = {
  operationId: string | null;
  observedOperationIds: Set<string>;
  result: Promise<boolean>;
  complete: (succeeded: boolean) => void;
  settleOnFailure?: boolean;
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
  const supersededOperationId = useRef<string | null>(null);
  const [statusRead, setStatusRead] = useState(false);
  const lastSucceededOperationId = useRef<string | null>(null);
  const [authPendingPrompt, setAuthPendingPrompt] =
    useState<DashboardPrompt | null>(null);
  const isSubmittingAuthPrompt =
    isSubmittingAuthPromptRequest || isAwaitingAuthPromptAdvance;

  const applyAuthState = useCallback((data: DashboardAuthStatusPayload) => {
    setStatusRead(true);
    let request = signIn.current;
    if (data.status === "in_progress" && request?.operationId &&
        request.operationId !== data.operationId) {
      request.complete(false);
      request = createSignIn();
      signIn.current = request;
      shownPromptId.current = null;
      setAuthPendingPrompt(null);
      setAuthStatusError("");
      setIsAwaitingAuthPromptAdvance(false);
    }
    if (!request) {
      if (data.status !== "in_progress") return;
      request = createSignIn();
      signIn.current = request;
    }
    const superseded = data.status === "idle" || (
      request.operationId !== null && data.operationId !== request.operationId
    );
    supersededOperationId.current = superseded ? request.operationId : null;
    if (superseded) {
      data = { ...data, status: "failed", pendingPrompt: null, lastError: "This sign-in was superseded. Try again." };
    } else {
      observeOperation(request, data.operationId ?? null);
    }
    if (data.status === "succeeded") {
      lastSucceededOperationId.current = request.operationId;
      signIn.current = null;
      request.complete(true);
    } else if (superseded || (data.status === "failed" && (!data.canPrompt || request.settleOnFailure))) {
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
    !statusRead || authStatus === "in_progress",
    500,
    applyAuthState
  );

  const startReauthentication = useCallback(async () => {
    const finish = beginStatusAction();
    if (!finish) return;
    const request = signIn.current ?? createSignIn();
    signIn.current = request;
    supersededOperationId.current = null;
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
    join = false,
    operationId?: string,
    settleOnFailure = false
  ): Promise<boolean> => {
    const active = signIn.current;
    if (active) {
      if (!operationId || active.operationId === operationId || active.observedOperationIds.has(operationId)) {
        active.settleOnFailure ||= settleOnFailure;
        return active.result;
      }
      if (active.operationId && !settleOnFailure) return Promise.resolve(false);
      // Wait for the status poll to settle the current operation before following another one.
      return active.result.then((succeeded) => succeeded && active.observedOperationIds.has(operationId));
    }
    if (operationId && operationId === lastSucceededOperationId.current) {
      return Promise.resolve(true);
    }
    if (!join && !authCanPrompt) return Promise.resolve(false);

    const request = createSignIn();
    request.operationId = operationId ?? null;
    request.settleOnFailure = settleOnFailure;
    signIn.current = request;
    supersededOperationId.current = null;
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
      errorCode === "AUTH_IN_PROGRESS",
      error instanceof DashboardApiError ? error.operationId : undefined,
      error instanceof DashboardApiError && Boolean(error.actionResumeId)
    );
  }, [requestSignIn]);

  const dismissSupersededSignIn = useCallback((operationId: string) => {
    if (signIn.current || supersededOperationId.current !== operationId) return;
    supersededOperationId.current = null;
    setAuthStatus("idle");
    setAuthStatusError("");
  }, []);

  const observeSignIn = useCallback((operationId: string) => requestSignIn(true, operationId, true), [requestSignIn]);

  const authModalOpen = Boolean(authPendingPrompt) || authStatus === "failed";

  return {
    authModalOpen,
    authStatus,
    authStatusError,
    isStartingAuth,
    isSubmittingAuthPrompt,
    authPendingPrompt,
    requestKeywordReauthentication,
    dismissSupersededSignIn,
    observeSignIn,
    startReauthentication,
    submitAuthPromptResponse,
    authStatusLabel: authStatus === "failed" ? "Reauthentication failed. Try again." : "",
    canStartReauth:
      authCanPrompt &&
      !isStartingAuth &&
      !isSubmittingAuthPrompt &&
      authStatus !== "in_progress",
    showReauthButton: authStatus === "failed" && authCanPrompt,
  };
}
