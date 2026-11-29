import type { AsoSignInMethod, ReAuthenticateOptions } from "../services/auth/aso-auth-service";
import { logger } from "../utils/logger";
import { createDashboardPromptSession, type DashboardPromptState } from "./prompt-session";

export type DashboardAuthState = DashboardPromptState & {
  requiresTerminalAction: boolean;
};

export type DashboardSignIn = {
  operationId: string;
  result: Promise<AsoSignInMethod>;
};

export type ObserveDashboardSignIn = (signIn: DashboardSignIn) => DashboardSignIn["result"];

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
    let reusedSavedSession = false;
    const result = params.reAuthenticate({
      onUserActionRequired: session.markPrompted,
      onSavedSessionReused: () => { reusedSavedSession = true; },
      rememberCredentialsByDefault: true,
      promptHandler,
      ...(skipSavedSession && { skipSavedSession }),
    }).then<AsoSignInMethod>(() => reusedSavedSession ? "saved-session" : "credentials");
    signIn = { operationId: session.getState().operationId!, result };
    return result;
  });

  return {
    getState: (): DashboardAuthState => ({ ...session.getState(), requiresTerminalAction: false }),
    isInProgress: session.isInProgress,
    submitPromptResponse: session.submitPromptResponse,
    start,
    activeSignIn,
    async signInWithCredentials(observe: ObserveDashboardSignIn, signal?: AbortSignal): Promise<void> {
      // An explicit sign-in may have started while popularity was checking its cookies.
      let active = activeSignIn();
      while (active) {
        if (await observe(active) === "credentials") return;
        signal?.throwIfAborted();
        active = activeSignIn();
      }
      start(true);
      await observe(signIn!);
    },
  };
}
