import type { useAuthFlow } from "../hooks/use-auth-flow";
import type { usePrimaryAppSetupFlow } from "../hooks/use-primary-app-setup-flow";
import { AsoPromptDialog } from "./aso-prompt-dialog";

type DashboardPromptsProps = {
  auth: ReturnType<typeof useAuthFlow>;
  setup: ReturnType<typeof usePrimaryAppSetupFlow>;
};

export function DashboardPrompts({ auth, setup }: DashboardPromptsProps) {
  const {
    authModalOpen,
    authStatusError,
    isStartingAuth,
    isSubmittingAuthPrompt,
    authPendingPrompt,
    startReauthentication,
    submitAuthPromptResponse,
    authStatusLabel,
    canStartReauth,
    showReauthButton,
  } = auth;
  const {
    setupStatusError,
    setupPendingPrompt,
    isStartingSetup,
    isSubmittingSetupPrompt,
    setupModalOpen,
    startSetup,
    submitSetupPromptResponse,
  } = setup;

  return (
    <>
      <AsoPromptDialog
        open={setupModalOpen}
        fallbackTitle="Primary App ID Required"
        fallbackMessage="Enter a Primary App ID so the dashboard can refresh Apple Search Ads keyword data."
        statusError={setupStatusError}
        prompt={setupPendingPrompt}
        isSubmittingPrompt={isSubmittingSetupPrompt}
        onSubmitPrompt={(response) => {
          void submitSetupPromptResponse(response);
        }}
        actionButton={
          !setupPendingPrompt
            ? {
                label: "Retry Setup",
                busyLabel: "Starting...",
                disabled: isStartingSetup,
                onClick: () => {
                  void startSetup();
                },
              }
            : null
        }
      />
      <AsoPromptDialog
        open={!setupModalOpen && authModalOpen}
        fallbackTitle="Apple Reauthentication Required"
        fallbackMessage={authStatusLabel}
        promptContext="Your Apple Search Ads session needs to be renewed."
        statusError={authStatusError}
        prompt={authPendingPrompt}
        isSubmittingPrompt={isSubmittingAuthPrompt}
        onSubmitPrompt={(response) => {
          void submitAuthPromptResponse(response);
        }}
        actionButton={
          showReauthButton
            ? {
                label: "Reauthenticate",
                busyLabel: "Starting...",
                disabled: !canStartReauth || isStartingAuth,
                onClick: () => {
                  void startReauthentication();
                },
              }
            : null
        }
      />
    </>
  );
}
