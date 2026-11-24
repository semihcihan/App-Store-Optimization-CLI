import { useCallback, useEffect, useState } from "react";
import { apiGet, apiWrite, toActionableErrorMessage } from "../app-helpers";
import type { useBackgroundRefresh } from "../hooks/use-background-refresh";
import { useDismissOnEscape } from "../hooks/use-menu-dismissal";
import { Button } from "../ui-react";

type DashboardSettings = {
  includeResearchAppsInKeywordRefresh: boolean;
  refreshMode: "startup" | "manual";
};

const DEFAULT_DASHBOARD_SETTINGS: DashboardSettings = {
  includeResearchAppsInKeywordRefresh: true,
  refreshMode: "startup",
};


type DashboardSettingsDialogProps = {
  open: boolean;
  onClose: () => void;
  refresh: Pick<ReturnType<typeof useBackgroundRefresh>, "settingsStatus" | "settingsAction" | "blockedBySignIn" | "start" | "stop">;
};

export function DashboardSettingsDialog({ open, onClose, refresh }: DashboardSettingsDialogProps) {
  const [dashboardSettings, setDashboardSettings] = useState<DashboardSettings>(
    DEFAULT_DASHBOARD_SETTINGS
  );
  const [isLoadingDashboardSettings, setIsLoadingDashboardSettings] =
    useState(false);
  const [dashboardSettingsError, setDashboardSettingsError] = useState("");
  const loadDashboardSettings = useCallback(async (): Promise<void> => {
    try {
      setIsLoadingDashboardSettings(true);
      setDashboardSettingsError("");
      const data = await apiGet<DashboardSettings>("/api/dashboard/settings");
      setDashboardSettings(data);
    } catch (error) {
      setDashboardSettingsError(
        toActionableErrorMessage(error, "Failed to load settings")
      );
    } finally {
      setIsLoadingDashboardSettings(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadDashboardSettings();
  }, [open, loadDashboardSettings]);

  const updateDashboardSettings = useCallback(
    async (patch: Partial<DashboardSettings>): Promise<void> => {
      setDashboardSettings((prev) => ({ ...prev, ...patch }));
      try {
        setDashboardSettingsError("");
        const data = await apiWrite<DashboardSettings>(
          "PATCH",
          "/api/dashboard/settings",
          patch
        );
        setDashboardSettings(data);
      } catch (error) {
        setDashboardSettingsError(
          toActionableErrorMessage(error, "Failed to save settings")
        );
        void loadDashboardSettings();
      }
    },
    [loadDashboardSettings]
  );

  useDismissOnEscape(onClose, open);
  if (!open) return null;

  return (
    <div
      className="dialog-backdrop settings-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      role="presentation"
    >
      <section
        className="dialog-card ui-card settings-dialog-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="dialog-header">
          <h2 id="settings-dialog-title">Settings</h2>
          <button
            type="button"
            className="dialog-close"
            aria-label="Close settings"
            onClick={onClose}
          >
            x
          </button>
        </header>
        <div className="dialog-content settings-dialog-content">
          {dashboardSettingsError ? (
            <p className="dialog-message error">{dashboardSettingsError}</p>
          ) : null}
          <div className="settings-row">
            <span className="settings-label">
              Include research apps on keyword refresh
            </span>
            <button
              type="button"
              className={`settings-switch ${
                dashboardSettings.includeResearchAppsInKeywordRefresh
                  ? "on"
                  : ""
              }`}
              role="switch"
              aria-label="Include research apps on keyword refresh"
              aria-checked={
                dashboardSettings.includeResearchAppsInKeywordRefresh
              }
              disabled={isLoadingDashboardSettings}
              onClick={() => {
                void updateDashboardSettings({
                  includeResearchAppsInKeywordRefresh:
                    !dashboardSettings.includeResearchAppsInKeywordRefresh,
                });
              }}
            >
              <span className="settings-switch-knob" />
            </button>
          </div>
          <div className="settings-row settings-row-mode">
            <span className="settings-label">Refresh Mode</span>
            <div
              className="settings-segmented"
              role="group"
              aria-label="Refresh Mode"
            >
              <button
                type="button"
                className={
                  dashboardSettings.refreshMode === "startup"
                    ? "active"
                    : ""
                }
                disabled={isLoadingDashboardSettings}
                onClick={() => {
                  if (dashboardSettings.refreshMode === "startup") return;
                  void updateDashboardSettings({ refreshMode: "startup" });
                }}
              >
                Startup
              </button>
              <button
                type="button"
                className={
                  dashboardSettings.refreshMode === "manual"
                    ? "active"
                    : ""
                }
                disabled={isLoadingDashboardSettings}
                onClick={() => {
                  if (dashboardSettings.refreshMode === "manual") return;
                  void updateDashboardSettings({ refreshMode: "manual" });
                }}
              >
                Manual only
              </button>
            </div>
          </div>
          <div className="settings-actions">
            {refresh.settingsStatus ? (
              <span
                id="settings-refresh-status"
                className="settings-refresh-status"
                role="status"
              >
                {refresh.settingsStatus}
              </span>
            ) : null}
            {refresh.settingsAction === "stop" ? (
              <Button
                id="settings-refresh-action"
                type="button"
                variant="outline"
                disabled={refresh.blockedBySignIn}
                onClick={() => {
                  void refresh.stop();
                }}
              >
                Stop Refresh
              </Button>
            ) : refresh.settingsAction === "start" ? (
              <Button
                id="settings-refresh-action"
                type="button"
                variant="primary"
                disabled={refresh.blockedBySignIn}
                onClick={() => {
                  void refresh.start();
                }}
              >
                Refresh Now
              </Button>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );
}
