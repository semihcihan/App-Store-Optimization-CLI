import type { ReAuthenticateOptions } from "../services/auth/aso-auth-service";
import { logger } from "../utils/logger";
import { createDashboardPromptSession, type DashboardPromptState } from "./prompt-session";

export type DashboardAuthState = DashboardPromptState & {
  requiresTerminalAction: boolean;
};

export type DashboardSignIn = {
  operationId: string;
  result: Promise<unknown>;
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

  let signIn: DashboardSignIn | undefined;
  const activeSignIn = () => session.isInProgress() ? signIn : undefined;
  const start = (skipSavedSession = false) => session.start((promptHandler) => {
    const result = params.reAuthenticate({
      onUserActionRequired: session.markPrompted,
      rememberCredentialsByDefault: true,
      promptHandler,
      ...(skipSavedSession && { skipSavedSession }),
    });
    signIn = { operationId: session.getState().operationId!, result };
    return result;
  });

  return {
    getState: (): DashboardAuthState => ({ ...session.getState(), requiresTerminalAction: false }),
    isInProgress: session.isInProgress,
    submitPromptResponse: session.submitPromptResponse,
    start,
    activeSignIn,
    signInWithCredentials(): DashboardSignIn {
      const active = activeSignIn();
      if (active) return active;
      start(true);
      return signIn!;
    },
  };
}
