import { randomUUID } from "node:crypto";
import type {
  DashboardPrompt,
  AsoInteractivePromptResponse,
} from "../shared/aso-interactive-prompts";
import type { AsoPromptHandler } from "../services/prompts/aso-prompt-handler";

export type DashboardPromptStatus = "idle" | "in_progress" | "failed" | "succeeded";

export type DashboardPromptState = {
  status: DashboardPromptStatus;
  operationId: string | null;
  updatedAt: string | null;
  lastError: string | null;
  canPrompt: boolean;
  pendingPrompt: DashboardPrompt | null;
};

export function createDashboardPromptSession(options: {
  failureMessage: string;
  onError: (error: unknown, message: string) => void;
}) {
  let pending: {
    prompt: DashboardPrompt;
    resolve: (response: AsoInteractivePromptResponse) => void;
    reject: (error: Error) => void;
  } | null = null;
  let inFlight = false;
  const state: Omit<DashboardPromptState, "pendingPrompt"> = {
    status: "idle",
    operationId: null,
    updatedAt: null,
    lastError: null,
    canPrompt: true,
  };

  const markPrompted = () => {
    if (state.status === "in_progress") state.updatedAt = new Date().toISOString();
  };

  function setStatus(status: DashboardPromptStatus, lastError: string | null = null) {
    state.status = status;
    state.updatedAt = new Date().toISOString();
    state.lastError = lastError;
  }

  async function run<T>(
    operation: (promptHandler: AsoPromptHandler) => Promise<T>,
    onSucceeded?: (value: T) => void
  ) {
    try {
      const result = await operation({
        prompt: (prompt) =>
          new Promise((resolve, reject) => {
            if (pending) {
              reject(new Error("Another interactive prompt is already pending."));
              return;
            }
            pending = { prompt: { ...prompt, id: randomUUID() }, resolve, reject };
          }),
      });
      pending = null;
      setStatus("succeeded");
      onSucceeded?.(result);
    } catch (error) {
      const current = pending;
      pending = null;
      current?.reject(
        error instanceof Error ? error : new Error(String(error ?? "Interactive prompt failed."))
      );
      const message = error instanceof Error ? error.message : String(error);
      setStatus("failed", message || options.failureMessage);
      options.onError(error, message);
    } finally {
      inFlight = false;
    }
  }

  return {
    getState: (): DashboardPromptState => ({ ...state, pendingPrompt: pending?.prompt ?? null }),
    isInProgress: () => inFlight,
    markPrompted,
    submitPromptResponse(promptId: string, response: AsoInteractivePromptResponse): boolean {
      if (state.status !== "in_progress" || pending?.prompt.id !== promptId) return false;
      const current = pending;
      pending = null;
      markPrompted();
      current.resolve(response);
      return true;
    },
    start<T>(
      operation: (promptHandler: AsoPromptHandler) => Promise<T>,
      onSucceeded?: (value: T) => void
    ): boolean {
      if (inFlight) return false;
      inFlight = true;
      state.operationId = randomUUID();
      setStatus("in_progress");
      void run(operation, onSucceeded);
      return true;
    },
  };
}
