import type { AsoPromptHandler } from "../services/prompts/aso-prompt-handler";
import { logger } from "../utils/logger";
import { createDashboardPromptSession, type DashboardPromptState } from "./prompt-session";

export type DashboardSetupState = DashboardPromptState & {
  isRequired: boolean;
};

type CreateDashboardSetupStateParams = {
  isSetupRequired: () => boolean;
  resolvePrimaryAppId: (options?: {
    forcePrompt?: boolean;
    promptHandler?: AsoPromptHandler;
  }) => Promise<string>;
  onResolved?: (adamId: string) => void;
  onError: (error: unknown) => void;
};

export function createDashboardSetupStateManager(params: CreateDashboardSetupStateParams) {
  const session = createDashboardPromptSession({
    failureMessage: "Primary App ID setup failed.",
    onError: (error, message) => {
      params.onError(error);
      logger.error(`ASO dashboard setup failed: ${message}`);
    },
  });
  let forcePromptActive = false;

  return {
    getState(): DashboardSetupState {
      const state = session.getState();
      return {
        ...state,
        isRequired: (params.isSetupRequired() || forcePromptActive) && state.status !== "succeeded",
      };
    },
    submitPromptResponse: session.submitPromptResponse,
    start(options?: { forcePrompt?: boolean }): boolean {
      const forcePrompt = options?.forcePrompt === true || forcePromptActive;
      if (!params.isSetupRequired() && !forcePrompt) return false;
      return session.start(
        (promptHandler) => {
          forcePromptActive = forcePrompt;
          return params.resolvePrimaryAppId({ forcePrompt, promptHandler });
        },
        (adamId) => {
          forcePromptActive = false;
          params.onResolved?.(adamId);
        }
      );
    },
  };
}
