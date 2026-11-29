import { useCallback, useEffect, useState } from "react";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import { getBrowserLocale } from "./app-helpers";
import { DashboardPrompts } from "./components/dashboard-prompts";
import { DashboardSettingsDialog } from "./components/dashboard-settings-dialog";
import { DashboardSidebar } from "./components/dashboard-sidebar";
import { KeywordWorkspace } from "./components/keyword-workspace";
import { useDashboardFeedback } from "./components/status-banners";
import { useAuthFlow } from "./hooks/use-auth-flow";
import { useBackgroundRefresh } from "./hooks/use-background-refresh";
import { usePrimaryAppSetupFlow } from "./hooks/use-primary-app-setup-flow";
import { useSidebarApps } from "./hooks/use-sidebar-apps";

export function App() {
  const feedback = useDashboardFeedback();
  const sidebar = useSidebarApps(feedback.setErrorText);
  const auth = useAuthFlow();
  const setup = usePrimaryAppSetupFlow();
  const refresh = useBackgroundRefresh({
    observeSignIn: auth.observeSignIn,
    openSetupForAccessError: setup.openSetupModalForPrimaryAppAccessError,
    onRunCompleted: sidebar.loadApps,
    showError: feedback.setErrorText,
  });
  const [displayLocale] = useState(getBrowserLocale);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  const app = sidebar.selectedApp ?? {
    id: sidebar.selectedAppId,
    name: sidebar.selectedAppId === DEFAULT_RESEARCH_APP_ID ? "Research" : sidebar.selectedAppId,
  };
  useEffect(() => {
    document.title = `ASO Dashboard - ${app.name}`;
  }, [app.name]);

  return (
    <div id="app-shell" className="app-shell">
      <DashboardSidebar
        sidebar={sidebar}
        feedback={feedback}
        displayLocale={displayLocale}
        onOpenSettings={() => setSettingsOpen(true)}
      />
      <KeywordWorkspace
        app={app}
        isInitialLoad={sidebar.isInitialLoad}
        highlightAddKeywords={!sidebar.hasAnyAddedKeyword}
        displayLocale={displayLocale}
        feedback={feedback}
        reloadApps={sidebar.loadApps}
        auth={auth}
        openSetupForAccessError={setup.openSetupModalForPrimaryAppAccessError}
        refresh={refresh}
      />
      <DashboardSettingsDialog open={settingsOpen} onClose={closeSettings} refresh={refresh} />
      <DashboardPrompts auth={auth} setup={setup} />
    </div>
  );
}
