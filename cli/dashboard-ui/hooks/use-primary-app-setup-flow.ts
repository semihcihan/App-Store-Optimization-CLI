import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DashboardPrompt,
  AsoInteractivePromptResponse,
} from "../../shared/aso-interactive-prompts";
import {
  DashboardApiError,
  apiWrite,
  getDashboardApiErrorCode,
  isPrimaryAppIdReconfigureErrorCode,
  toActionableErrorMessage,
} from "../app-helpers";
import { useStatusPoll } from "./use-status-poll";

type DashboardSetupStatus = "idle" | "in_progress" | "failed" | "succeeded";

type DashboardSetupStatusPayload = {
  status: DashboardSetupStatus;
  operationId: string | null;
  updatedAt: string | null;
  lastError: string | null;
  canPrompt: boolean;
  isRequired: boolean;
  pendingPrompt: DashboardPrompt | null;
};

type StartSetupOptions = {
  forcePrompt?: boolean;
  initialError?: string;
};

export function usePrimaryAppSetupFlow() {
  const [setupStatus, setSetupStatus] = useState<DashboardSetupStatus | null>(null);
  const [setupStatusError, setSetupStatusError] = useState("");
  const [setupPendingPrompt, setSetupPendingPrompt] =
    useState<DashboardPrompt | null>(null);
  const [isSetupRequired, setIsSetupRequired] = useState(false);
  const [isStartingSetup, setIsStartingSetup] = useState(false);
  const [isSubmittingSetupPromptRequest, setIsSubmittingSetupPromptRequest] =
    useState(false);
  const [isAwaitingSetupPromptAdvance, setIsAwaitingSetupPromptAdvance] =
    useState(false);
  const shownPromptId = useRef<string | null>(null);
  const expectedOperationId = useRef<string | null>(null);
  const isSubmittingSetupPrompt =
    isSubmittingSetupPromptRequest || isAwaitingSetupPromptAdvance;

  const applySetupState = useCallback((data: DashboardSetupStatusPayload) => {
    expectedOperationId.current = data.status === "in_progress" ? data.operationId ?? null : null;
    setSetupStatus(data.status);
    setIsSetupRequired(Boolean(data.isRequired));
    const prompt = data.pendingPrompt;
    if (data.status !== "in_progress" || prompt) {
      const nextId = prompt?.id ?? null;
      if (shownPromptId.current !== nextId || data.status !== "in_progress") {
        setSetupStatusError(data.status === "failed" ? data.lastError?.trim() || "Primary App ID setup failed." : "");
        setIsAwaitingSetupPromptAdvance(false);
      }
      shownPromptId.current = nextId;
      setSetupPendingPrompt(prompt ?? null);
    } else {
      setIsAwaitingSetupPromptAdvance(shownPromptId.current !== null);
    }
  }, []);

  const applyPolledStatus = useCallback((data: DashboardSetupStatusPayload) => {
    const expected = expectedOperationId.current;
    if (expected && data.operationId !== expected) {
      applySetupState({
        ...data,
        status: "failed",
        pendingPrompt: null,
        lastError: "This setup was superseded. Try again.",
      });
      return;
    }
    applySetupState(data);
  }, [applySetupState]);

  const beginStatusAction = useStatusPoll(
    "/api/aso/setup/status",
    setupStatus === null || setupStatus === "in_progress",
    500,
    applyPolledStatus
  );

  const startSetup = useCallback(async (options?: StartSetupOptions) => {
    const finish = beginStatusAction();
    if (!finish) return;
    expectedOperationId.current = null;
    shownPromptId.current = null;
    setSetupPendingPrompt(null);
    setIsAwaitingSetupPromptAdvance(false);
    const forcePrompt = options?.forcePrompt === true;
    const initialError = options?.initialError?.trim() ?? "";
    if (initialError) {
      setSetupStatusError(initialError);
    }
    try {
      setIsStartingSetup(true);
      const data = await apiWrite<DashboardSetupStatusPayload>(
        "POST",
        forcePrompt ? "/api/aso/setup/start?force=1" : "/api/aso/setup/start",
        {}
      );
      applySetupState(data);
      if (initialError) {
        setSetupStatusError(initialError);
      }
    } catch (error) {
      const code = getDashboardApiErrorCode(error);
      if (code === "SETUP_IN_PROGRESS") {
        expectedOperationId.current = error instanceof DashboardApiError ? error.operationId ?? null : null;
        setSetupStatus("in_progress");
      } else if (code === "SETUP_NOT_REQUIRED") {
        setSetupStatus(null);
      } else {
        setSetupStatus("failed");
        setSetupStatusError(toActionableErrorMessage(error, "Failed to start Primary App ID setup."));
      }
    } finally {
      setIsStartingSetup(false);
      finish();
    }
  }, [applySetupState, beginStatusAction]);

  const submitSetupPromptResponse = useCallback(
    async (response: AsoInteractivePromptResponse) => {
      const prompt = setupPendingPrompt;
      if (!prompt || isAwaitingSetupPromptAdvance) return;
      const finish = beginStatusAction();
      if (!finish) return;
      try {
        setIsSubmittingSetupPromptRequest(true);
        setSetupStatusError("");
        const data = await apiWrite<DashboardSetupStatusPayload>(
          "POST",
          "/api/aso/setup/respond",
          { ...response, promptId: prompt.id }
        );
        applyPolledStatus(data);
      } catch (error) {
        if (getDashboardApiErrorCode(error) === "PROMPT_CHANGED") {
          setIsAwaitingSetupPromptAdvance(true);
        }
        setSetupStatusError(toActionableErrorMessage(error, "Failed to submit Primary App ID."));
      } finally {
        setIsSubmittingSetupPromptRequest(false);
        finish();
      }
    },
    [applyPolledStatus, setupPendingPrompt, beginStatusAction, isAwaitingSetupPromptAdvance]
  );

  const openSetupModalForPrimaryAppAccessError = useCallback(
    (error: unknown): boolean => {
      const errorCode = getDashboardApiErrorCode(error);
      if (!isPrimaryAppIdReconfigureErrorCode(errorCode)) return false;
      void startSetup({
        forcePrompt: true,
        initialError: toActionableErrorMessage(
          error,
          "Current Primary App ID is not accessible for this Apple Ads account."
        ),
      });
      return true;
    },
    [startSetup]
  );

  useEffect(() => {
    if (!isSetupRequired) return;
    if (setupStatus !== "idle") return;
    if (isStartingSetup || isSubmittingSetupPrompt) return;
    void startSetup();
  }, [
    isSetupRequired,
    setupStatus,
    isStartingSetup,
    isSubmittingSetupPrompt,
    startSetup,
  ]);

  const setupModalOpen = useMemo(
    () => isSetupRequired && (Boolean(setupPendingPrompt) || setupStatus === "failed"),
    [isSetupRequired, setupPendingPrompt, setupStatus]
  );

  return {
    setupStatus: setupStatus ?? "idle",
    setupStatusError,
    setupPendingPrompt,
    isSetupRequired,
    isStartingSetup,
    isSubmittingSetupPrompt,
    setupModalOpen,
    startSetup,
    submitSetupPromptResponse,
    openSetupModalForPrimaryAppAccessError,
  };
}
