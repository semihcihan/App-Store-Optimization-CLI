import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { DEFAULT_RESEARCH_APP_ID } from "../../shared/aso-research";
import { formatCount, formatRatingValue, formatSignedNumber, getIconUrl, getNumberDelta, roundTo, toActionableErrorMessage } from "../app-helpers";
import { useAddAppSearch } from "../hooks/use-add-app-search";
import type { AppItem, useSidebarApps } from "../hooks/use-sidebar-apps";
import { Button } from "../ui-react";
import { AddAppDialog } from "./add-app-dialog";
import { AppActionMenu } from "./app-action-menu";
import { ContextDeleteConfirm, DELETE_CONFIRM_MENU_SIZE } from "./context-delete-confirm";
import { clampFloatingPosition } from "./floating-menu-position";
import type { DashboardFeedback } from "./status-banners";

const SIDEBAR_SELECTION_CONTROL_SELECTOR = ".app-id-copy-target, .app-id-copy-icon";
const APP_ACTION_MENU_SIZE = { width: 170, height: 58 };

type SidebarMenu = {
  kind: "actions" | "confirm-delete";
  x: number;
  y: number;
  app: AppItem;
};

function CopyIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M15 9V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M20 6L9 17l-5-5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SettingsIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M4 7h10M18 7h2M4 12h2M10 12h10M4 17h8M16 17h4"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <path
        d="M16 5.2a1.8 1.8 0 1 1 0 3.6 1.8 1.8 0 0 1 0-3.6ZM8 10.2a1.8 1.8 0 1 1 0 3.6 1.8 1.8 0 0 1 0-3.6ZM14 15.2a1.8 1.8 0 1 1 0 3.6 1.8 1.8 0 0 1 0-3.6Z"
        stroke="currentColor"
        strokeWidth="1.8"
      />
    </svg>
  );
}

function isSidebarSelectionControlTarget(target: EventTarget | null): boolean {
  if (target instanceof Element) {
    return target.closest(SIDEBAR_SELECTION_CONTROL_SELECTOR) !== null;
  }
  if (target instanceof Node) {
    return target.parentElement?.closest(SIDEBAR_SELECTION_CONTROL_SELECTOR) != null;
  }
  return false;
}

type DashboardSidebarProps = {
  sidebar: ReturnType<typeof useSidebarApps>;
  feedback: DashboardFeedback;
  displayLocale?: string;
  onOpenSettings: () => void;
};

export function DashboardSidebar({ sidebar, feedback, displayLocale, onOpenSettings }: DashboardSidebarProps) {
  const {
    selectedAppId, selectedApp, isInitialLoad, selectApp, addApps, deleteApp,
    researchApps, ownedApps, existingOwnedAppIds, hasAnyAddedNonDefaultApp,
  } = sidebar;
  const { setErrorText, setSuccessText, setLoadingText } = feedback;
  const [researchSectionCollapsed, setResearchSectionCollapsed] = useState(false);
  const [copiedAppId, setCopiedAppId] = useState<string | null>(null);
  const [isAddingApp, setIsAddingApp] = useState(false);
  const [menu, setMenu] = useState<SidebarMenu | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);

  useLayoutEffect(closeMenu, [closeMenu, selectedAppId, selectedApp?.instanceId]);

  useEffect(() => {
    if (!copiedAppId) return;
    const timeout = window.setTimeout(() => setCopiedAppId(null), 1500);
    return () => window.clearTimeout(timeout);
  }, [copiedAppId]);

  const {
    isAddAppPopoverOpen,
    addAppSearchTerm,
    addAppSearchInputRef,
    addAppSearchError,
    addAppSearchWarning,
    isAddAppSearching,
    selectedAddCandidates,
    selectedAddCandidateList,
    trimmedAddAppSearchTerm,
    addAppCandidates,
    setAddAppSearchTerm,
    openAddAppPopover,
    closeAddAppPopover,
    toggleAddCandidateSelection,
    removeSelectedCandidates,
  } = useAddAppSearch();

  const copyAppId = useCallback(async (appId: string) => {
    try {
      await navigator.clipboard.writeText(appId);
      setCopiedAppId(appId);
    } catch {
      setErrorText("Failed to copy app ID.");
    }
  }, [setErrorText]);

  const onSidebarAppClickCapture = useCallback(
    (event: React.MouseEvent<HTMLElement>, appId: string) => {
      if (isSidebarSelectionControlTarget(event.target)) return;
      selectApp(appId);
    },
    [selectApp]
  );

  const onSidebarAppContextMenuOpen = (event: React.MouseEvent<HTMLElement>, app: AppItem) => {
    if (app.id === DEFAULT_RESEARCH_APP_ID || isSidebarSelectionControlTarget(event.target)) return;
    event.preventDefault();
    event.stopPropagation();

    const position = clampFloatingPosition(
      event.clientX, event.clientY, APP_ACTION_MENU_SIZE.width, APP_ACTION_MENU_SIZE.height
    );
    setMenu({ kind: "actions", ...position, app });
  };

  const deleteSidebarApp = async (app: AppItem) => {
    try {
      setErrorText("");
      setSuccessText("");
      setLoadingText(`Deleting "${app.name}"...`);
      await deleteApp(app.id, app.instanceId);
      setMenu((current) =>
        current?.app.id === app.id && current.app.instanceId === app.instanceId ? null : current
      );
      setSuccessText(`Deleted "${app.name}".`);
    } catch (error) {
      setErrorText(toActionableErrorMessage(error, "Failed to delete app"));
    } finally {
      setLoadingText("");
    }
  };

  const onAddApp = async (event: React.FormEvent) => {
    event.preventDefault();
    if (selectedAddCandidateList.length === 0) {
      setErrorText("Select at least one app or research name.");
      return;
    }

    try {
      setErrorText("");
      setSuccessText("");
      setIsAddingApp(true);
      setLoadingText(
        `Adding ${selectedAddCandidateList.length} item${selectedAddCandidateList.length === 1 ? "" : "s"}...`
      );
      const { succeededKeys, failedErrors } = await addApps(selectedAddCandidateList);
      const addedCount = succeededKeys.length;

      if (failedErrors.length === 0) {
        setSuccessText(`Added ${addedCount} item${addedCount === 1 ? "" : "s"}.`);
        closeAddAppPopover();
      } else {
        removeSelectedCandidates(succeededKeys);
        const failureText = toActionableErrorMessage(
          failedErrors[0],
          "Failed to add selected items"
        );
        if (addedCount > 0) {
          setErrorText(
            `Added ${addedCount} item${addedCount === 1 ? "" : "s"}, ${failedErrors.length} failed. ${failureText}`
          );
        } else {
          setErrorText(failureText);
        }
      }
    } catch (error) {
      setErrorText(toActionableErrorMessage(error, "Failed to add selected items"));
    } finally {
      setIsAddingApp(false);
      setLoadingText("");
    }
  };

  return (
    <>
      <aside className="sidebar ui-card" aria-label="Apps">
        <div className="sidebar-header">
          <div className="sidebar-header-top">
            <div className="sidebar-brand">
              <img src="/aso-sidebar-icon.png" alt="" className="sidebar-brand-icon" aria-hidden="true" />
              <h1>ASO Dashboard</h1>
            </div>
            <Button
              id="dashboard-settings-toggle"
              variant="outline"
              size="sm"
              type="button"
              aria-label="Open settings"
              title="Settings"
              onClick={onOpenSettings}
            >
              <SettingsIcon />
            </Button>
          </div>
          <p className="sidebar-subtitle"></p>
          <div className="sidebar-actions">
            <div className="onboarding-target-slot">
              <Button
                id="add-app-toggle"
                type="button"
                className={!hasAnyAddedNonDefaultApp ? "onboarding-highlight" : ""}
                aria-expanded={isAddAppPopoverOpen}
                aria-label="Add app"
                onClick={openAddAppPopover}
              >
                +
              </Button>
            </div>
          </div>
        </div>

        <div className="apps-list" role="tablist" aria-label="Applications">
          <section className="apps-section">
            <div className="apps-section-header">
              <button
                type="button"
                className="apps-section-toggle"
                aria-expanded={!researchSectionCollapsed}
                aria-label={
                  researchSectionCollapsed
                    ? "Expand Research section"
                    : "Collapse Research section"
                }
                onClick={() =>
                  setResearchSectionCollapsed((prev) => !prev)
                }
              >
                <span className="apps-section-title">Research</span>
                <span className="apps-section-toggle-icon" aria-hidden="true">
                  {researchSectionCollapsed ? "▸" : "▾"}
                </span>
              </button>
            </div>
            {!researchSectionCollapsed ? (
              <>
                {researchApps.length === 0 ? (
                  <button
                    className={`app-item ${selectedAppId === DEFAULT_RESEARCH_APP_ID ? "active" : ""}`}
                    data-app-id={DEFAULT_RESEARCH_APP_ID}
                    role="tab"
                    aria-selected={selectedAppId === DEFAULT_RESEARCH_APP_ID}
                    onClickCapture={(event) =>
                      onSidebarAppClickCapture(event, DEFAULT_RESEARCH_APP_ID)
                    }
                  >
                    <span className="research-icon" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none">
                        <path d="M12 3l2.7 5.3L20 11l-5.3 2.7L12 19l-2.7-5.3L4 11l5.3-2.7L12 3z" strokeWidth="1.6" />
                      </svg>
                    </span>
                    <span className="app-meta">
                      <span className="app-name">Research</span>
                    </span>
                  </button>
                ) : null}
                {researchApps.map((app) => {
                  const isSelected = selectedAppId === app.id;
                  return (
                    <button
                      key={app.id}
                      className={`app-item ${isSelected ? "active" : ""}`}
                      data-app-id={app.id}
                      role="tab"
                      aria-selected={isSelected}
                      onClickCapture={(event) => onSidebarAppClickCapture(event, app.id)}
                      onContextMenu={(event) =>
                        onSidebarAppContextMenuOpen(event, app)
                      }
                    >
                      <span className="research-icon" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none">
                          <path d="M12 3l2.7 5.3L20 11l-5.3 2.7L12 19l-2.7-5.3L4 11l5.3-2.7L12 3z" strokeWidth="1.6" />
                        </svg>
                      </span>
                      <span className="app-meta">
                        <span className="app-name">{app.name}</span>
                      </span>
                    </button>
                  );
                })}
              </>
            ) : null}
          </section>

          <section className="apps-section">
            <p className="apps-section-title">Apps</p>
            {ownedApps.map((app) => {
              const isSelected = selectedAppId === app.id;
              const iconUrl = getIconUrl({
                appId: app.id,
                name: app.name,
                icon: app.icon,
              });
              const initials = app.name.slice(0, 2).toUpperCase();
              const hasRatingSnapshot =
                typeof app.averageUserRating === "number" ||
                typeof app.userRatingCount === "number";
              const ratingValue =
                typeof app.averageUserRating === "number"
                  ? formatRatingValue(app.averageUserRating, displayLocale)
                  : "-";
              const ratingsCount =
                typeof app.userRatingCount === "number"
                  ? formatCount(app.userRatingCount, displayLocale)
                  : "-";
              const ratingDelta = getNumberDelta(
                app.averageUserRating,
                app.previousAverageUserRating
              );
              const ratingsCountDelta = getNumberDelta(
                app.userRatingCount,
                app.previousUserRatingCount
              );
              const roundedRatingDelta =
                ratingDelta == null ? null : roundTo(ratingDelta, 1);
              const roundedRatingsCountDelta =
                ratingsCountDelta == null ? null : roundTo(ratingsCountDelta, 0);
              const showRatingDelta =
                roundedRatingDelta != null && roundedRatingDelta !== 0;
              const showRatingsCountDelta =
                roundedRatingsCountDelta != null && roundedRatingsCountDelta !== 0;
              const ratingDeltaLabel = showRatingDelta
                ? formatSignedNumber(roundedRatingDelta as number, displayLocale, 1)
                : "";
              const ratingsCountDeltaLabel = showRatingsCountDelta
                ? formatSignedNumber(
                    roundedRatingsCountDelta as number,
                    displayLocale,
                    0
                  )
                : "";
              const ratingDeltaClass =
                roundedRatingDelta != null && roundedRatingDelta > 0
                  ? "up"
                  : "down";
              const ratingsCountDeltaClass =
                roundedRatingsCountDelta != null && roundedRatingsCountDelta > 0
                  ? "up"
                  : "down";
              return (
                <div
                  key={app.id}
                  className={`app-item ${isSelected ? "active" : ""}`}
                  data-app-id={app.id}
                  role="tab"
                  tabIndex={0}
                  aria-selected={isSelected}
                  onClickCapture={(event) => onSidebarAppClickCapture(event, app.id)}
                  onContextMenu={(event) => onSidebarAppContextMenuOpen(event, app)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    selectApp(app.id);
                  }}
                >
                  {iconUrl ? (
                    <img
                      src={iconUrl}
                      alt=""
                      loading="lazy"
                      onError={(event) => {
                        const img = event.currentTarget;
                        img.style.display = "none";
                        const fallback = img.parentElement?.querySelector(".app-fallback");
                        if (fallback instanceof HTMLElement) fallback.style.display = "inline-flex";
                      }}
                    />
                  ) : null}
                  <span className="app-fallback" style={{ display: iconUrl ? "none" : "inline-flex" }}>
                    {initials}
                  </span>
                  <span className="app-meta">
                    <span className="app-name">{app.name}</span>
                    <span className="app-id-row">
                      {isSelected ? (
                        <button
                          type="button"
                          className="app-id app-id-copy-target"
                          title="Copy app ID"
                          aria-label={`Copy app ID ${app.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            void copyAppId(app.id);
                          }}
                        >
                          {app.id}
                        </button>
                      ) : (
                        <span className="app-id">{app.id}</span>
                      )}
                      <button
                        type="button"
                        className={`app-id-copy-icon ${copiedAppId === app.id ? "is-copied" : ""} ${isSelected ? "" : "is-hidden"}`}
                        title={copiedAppId === app.id ? "Copied!" : "Copy app ID"}
                        aria-label={`Copy app ID ${app.id}`}
                        aria-hidden={!isSelected}
                        tabIndex={isSelected ? 0 : -1}
                        onClick={(event) => {
                          event.stopPropagation();
                          void copyAppId(app.id);
                        }}
                      >
                        {copiedAppId === app.id ? <CheckIcon /> : <CopyIcon />}
                      </button>
                    </span>
                    {hasRatingSnapshot ? (
                      <span className="app-rating-summary" aria-label="Rating summary">
                        <span className="app-rating-group">
                          <span className="app-rating-star" aria-hidden="true">
                            ★
                          </span>
                          <span className="app-rating-value">{ratingValue}</span>
                          {showRatingDelta ? (
                            <span className={`delta ${ratingDeltaClass}`}>
                              {ratingDeltaLabel}
                            </span>
                          ) : null}
                        </span>
                        <span className="app-rating-separator" aria-hidden="true">
                          •
                        </span>
                        <span className="app-rating-group">
                          <span className="app-rating-value">{ratingsCount}</span>
                          {showRatingsCountDelta ? (
                            <span className={`delta ${ratingsCountDeltaClass}`}>
                              {ratingsCountDeltaLabel}
                            </span>
                          ) : null}
                        </span>
                      </span>
                    ) : null}
                  </span>
                </div>
              );
            })}
          </section>
        </div>
      </aside>
      <AddAppDialog
        open={isAddAppPopoverOpen}
        onClose={closeAddAppPopover}
        onSubmit={onAddApp}
        searchTerm={addAppSearchTerm}
        onSearchTermChange={setAddAppSearchTerm}
        inputRef={addAppSearchInputRef}
        candidates={addAppCandidates}
        selectedCandidates={selectedAddCandidates}
        onToggleCandidateSelection={toggleAddCandidateSelection}
        selectedCount={selectedAddCandidateList.length}
        isSearching={isAddAppSearching}
        searchError={addAppSearchError}
        searchWarning={addAppSearchWarning}
        trimmedSearchTerm={trimmedAddAppSearchTerm}
        isBusy={isAddingApp}
        isColdStart={isInitialLoad}
        isOwnedAppId={(appId) => existingOwnedAppIds.has(appId)}
      />
      {menu?.kind === "actions" ? (
        <AppActionMenu
          x={menu.x}
          y={menu.y}
          onDismiss={closeMenu}
          onDelete={() => {
            const position = clampFloatingPosition(
              menu.x, menu.y, DELETE_CONFIRM_MENU_SIZE.width, DELETE_CONFIRM_MENU_SIZE.height
            );
            setMenu({ ...menu, ...position, kind: "confirm-delete" });
          }}
        />
      ) : null}
      {menu?.kind === "confirm-delete" ? (
        <ContextDeleteConfirm
          x={menu.x}
          y={menu.y}
          title="Delete app?"
          message={`Delete "${menu.app.name}"?`}
          onCancel={closeMenu}
          onConfirm={() => {
            closeMenu();
            void deleteSidebarApp(menu.app);
          }}
        />
      ) : null}
    </>
  );
}
