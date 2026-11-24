import { randomUUID } from "node:crypto";
import type { DashboardPrompt, AsoInteractivePromptResponse } from "../shared/aso-interactive-prompts";
import type { ReAuthenticateOptions } from "../services/auth/aso-auth-service";
import { logger } from "../utils/logger";
import { createDashboardPromptSession } from "./prompt-session";

export type DashboardAuthStatus = "idle" | "in_progress" | "failed" | "succeeded";

export type DashboardAuthState = {
  status: DashboardAuthStatus;
  operationId: string | null;
  updatedAt: string | null;
  lastError: string | null;
  requiresTerminalAction: boolean;
  canPrompt: boolean;
  pendingPrompt: DashboardPrompt | null;
};

type CreateDashboardAuthStateParams = {
  reAuthenticate: (options: ReAuthenticateOptions) => Promise<unknown>;
  onError: (error: unknown) => void;
};

function nowIsoString(): string {
  return new Date().toISOString();
}

export function createDashboardAuthStateManager(
  params: CreateDashboardAuthStateParams
) {
  const state: Omit<DashboardAuthState, "canPrompt" | "pendingPrompt"> = {
    status: "idle",
    operationId: null,
    updatedAt: null,
    lastError: null,
    requiresTerminalAction: false,
  };
  const promptSession = createDashboardPromptSession();

  let inFlight: Promise<void> | null = null;

  const setState = (
    status: DashboardAuthStatus,
    lastError: string | null = null
  ): void => {
    state.status = status;
    state.updatedAt = nowIsoString();
    state.lastError = lastError;
    state.requiresTerminalAction = false;
  };

  const markPrompted = (): void => {
    if (state.status !== "in_progress") return;
    state.updatedAt = nowIsoString();
  };

  return {
    getState(): DashboardAuthState {
      return {
        status: state.status,
        operationId: state.operationId,
        updatedAt: state.updatedAt,
        lastError: state.lastError,
        requiresTerminalAction: state.requiresTerminalAction,
        canPrompt: true,
        pendingPrompt: promptSession.getPendingPrompt(),
      };
    },

    isInProgress(): boolean {
      return inFlight != null;
    },

    submitPromptResponse(promptId: string, response: AsoInteractivePromptResponse): boolean {
      if (state.status !== "in_progress") return false;
      const accepted = promptSession.submitPromptResponse(promptId, response);
      if (accepted) {
        state.updatedAt = nowIsoString();
      }
      return accepted;
    },

    start(): boolean {
      if (inFlight) return false;

      state.operationId = randomUUID();
      setState("in_progress", null);
      promptSession.reset();
      inFlight = params
        .reAuthenticate({
          onUserActionRequired: () => {
            markPrompted();
          },
          rememberCredentialsByDefault: true,
          promptHandler: promptSession.createPromptHandler(),
        })
        .then(() => {
          promptSession.reset();
          setState("succeeded", null);
        })
        .catch((error) => {
          promptSession.failPendingPrompt(error);
          const message = error instanceof Error ? error.message : String(error);
          setState("failed", message || "Authentication failed.");
          params.onError(error);
          logger.error(`ASO dashboard reauthentication failed: ${message}`);
        })
        .finally(() => {
          inFlight = null;
        });

      return true;
    },
  };
}
