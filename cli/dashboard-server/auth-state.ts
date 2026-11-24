import type { ReAuthenticateOptions } from "../services/auth/aso-auth-service";
import { logger } from "../utils/logger";
import { createDashboardPromptSession, type DashboardPromptState } from "./prompt-session";

export type DashboardAuthState = DashboardPromptState & {
  requiresTerminalAction: boolean;
};

type CreateDashboardAuthStateParams = {
  reAuthenticate: (options: ReAuthenticateOptions) => Promise<unknown>;
  onError: (error: unknown) => void;
};

export function createDashboardAuthStateManager(params: CreateDashboardAuthStateParams) {
  const session = createDashboardPromptSession({
    failureMessage: "Authentication failed.",
    onError: (error, message) => {
      params.onError(error);
      logger.error(`ASO dashboard reauthentication failed: ${message}`);
    },
  });

  return {
    getState: (): DashboardAuthState => ({ ...session.getState(), requiresTerminalAction: false }),
    isInProgress: session.isInProgress,
    submitPromptResponse: session.submitPromptResponse,
    start: () => session.start((promptHandler) => params.reAuthenticate({
      onUserActionRequired: session.markPrompted,
      rememberCredentialsByDefault: true,
      promptHandler,
    })),
  };
}
