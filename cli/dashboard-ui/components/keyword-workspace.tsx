import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { sanitizeKeywords } from "../../domain/keywords/policy";
import { ASO_MAX_KEYWORDS, ASO_MAX_KEYWORDS_PER_REQUEST_ERROR } from "../../shared/aso-keyword-limits";
import { copyTextToClipboard, formatDate, getChange, keywordSkipMessage, toActionableErrorMessage } from "../app-helpers";
import type { useAuthFlow } from "../hooks/use-auth-flow";
import type { useBackgroundRefresh } from "../hooks/use-background-refresh";
import { useKeywordActions } from "../hooks/use-keyword-actions";
import { keywordRecordKey, type KeywordScope } from "../hooks/use-keyword-page";
import { useKeywordTable, type KeywordRowTarget, type KeywordSelectionTarget } from "../hooks/use-keyword-table";
import { Badge, Button, Card, Input } from "../ui-react";
import { ContextDeleteConfirm, DELETE_CONFIRM_MENU_SIZE } from "./context-delete-confirm";
import { clampFloatingPosition } from "./floating-menu-position";
import { KeywordActionMenu } from "./keyword-action-menu";
import { KeywordNotesDialog, type KeywordNotesTarget } from "./keyword-notes-dialog";
import { KeywordTableHeader } from "./keyword-table-header";
import { PackageUpdateNotice } from "./package-update-notice";
import { PositionHistoryDialog } from "./position-history-dialog";
import { StatusBanners, type DashboardFeedback } from "./status-banners";
import { TopAppsDialog } from "./top-apps-dialog";

const MOBILE_BREAKPOINT = "(max-width: 980px)";
const KEYWORD_ACTION_MENU_SIZE = { width: 190, height: 134 };

type KeywordMenu = {
  kind: "actions" | "confirm-delete";
  x: number;
  y: number;
  keywords: string[];
  target: KeywordSelectionTarget;
  appName: string;
};

type KeywordDetail = {
  kind: "top-apps" | "position-history";
  keyword: string;
  scope: KeywordScope;
};

function formatKeywordDeleteLabel(keywords: string[]) {
  return keywords.length === 1 ? `"${keywords[0]}"` : `${keywords.length} keywords`;
}

function areKeywordListsEqual(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  return a.every((keyword, index) => keyword === b[index]);
}

function HeartIcon({ filled }: { filled: boolean }) {
  return (
    <span aria-hidden="true" className="favorite-heart-icon">
      {filled ? "♥" : "♡"}
    </span>
  );
}

type KeywordWorkspaceProps = {
  app: { id: string; instanceId?: string; name: string; kind?: "owned" | "research" };
  isInitialLoad: boolean;
  highlightAddKeywords: boolean;
  displayLocale?: string;
  feedback: DashboardFeedback;
  reloadApps: () => Promise<void>;
  auth: Pick<ReturnType<typeof useAuthFlow>, "authModalOpen" | "requestKeywordReauthentication">;
  openSetupForAccessError: (error: unknown) => boolean;
  refresh: Pick<ReturnType<typeof useBackgroundRefresh>, "getBanner" | "blockedBySignIn" | "start" | "settledDataKey">;
};

export function KeywordWorkspace({
  app, isInitialLoad, highlightAddKeywords, displayLocale, feedback,
  reloadApps, auth, openSetupForAccessError, refresh,
}: KeywordWorkspaceProps) {
  const { id: selectedAppId, instanceId: selectedAppInstanceId, name: selectedAppName } = app;
  const { setLoadingText, setErrorText, setSuccessText } = feedback;
  const [notesEditor, setNotesEditor] = useState<KeywordNotesTarget | null>(null);
  const [menu, setMenu] = useState<KeywordMenu | null>(null);
  const [detailSelection, setDetailSelection] = useState<KeywordDetail | null>(null);
  const [addInput, setAddInput] = useState("");
  const addKeywordsInputRef = useRef<HTMLInputElement | null>(null);
  const [isCompactLayout, setIsCompactLayout] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.matchMedia(MOBILE_BREAKPOINT).matches;
  });
  const showRankingColumns = app.kind !== "research";
  const keywordTable = useKeywordTable({
    appId: selectedAppId,
    instanceId: selectedAppInstanceId,
    showRankingColumns,
    enabled: !isInitialLoad,
  });
  const {
    rows: keywords,
    refresh: refreshAffectedKeywords,
    view: keywordView,
    viewKey: keywordViewKey,
    scope: keywordScope,
    selectedKeywords,
    visibleSelection,
    clearSelection,
    captureSelection,
    deleteKeywords,
    selectForContext,
    onSelectRow: onSelectKeywordRow,
  } = keywordTable;
  const associatedKeywordCount = keywordView?.associatedCount ?? 0;
  const failedKeywordCount = keywordView?.failedCount ?? 0;
  const keywordTotalCount = keywordView?.totalCount ?? 0;
  const keywordTotalPages = keywordView?.totalPages ?? 1;
  const lastSyncedRefresh = useRef<string | null>(null);
  const { settledDataKey } = refresh;
  useEffect(() => {
    if (isInitialLoad || !settledDataKey || lastSyncedRefresh.current === settledDataKey) return;
    lastSyncedRefresh.current = settledDataKey;
    void refreshAffectedKeywords(keywordScope);
  }, [isInitialLoad, settledDataKey, refreshAffectedKeywords, keywordScope]);

  const closeMenu = useCallback(() => setMenu(null), []);
  const closeDetail = useCallback(() => setDetailSelection(null), []);
  const detail = detailSelection?.scope.appId === selectedAppId
    && detailSelection.scope.instanceId === selectedAppInstanceId ? detailSelection : null;
  const openDetail = (kind: KeywordDetail["kind"], keyword: string) => {
    setDetailSelection({ kind, keyword, scope: keywordScope });
  };
  useLayoutEffect(closeMenu, [closeMenu, keywordViewKey, selectedAppId, selectedAppInstanceId]);
  useLayoutEffect(closeDetail, [closeDetail, selectedAppId, selectedAppInstanceId]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia(MOBILE_BREAKPOINT);
    const update = (event?: MediaQueryListEvent) => {
      setIsCompactLayout(event ? event.matches : media.matches);
    };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const emptyStateText =
    associatedKeywordCount === 0
      ? "No keywords yet for this app."
      : "No keywords match the current search/filters.";

  const keywordActions = useKeywordActions({
    requestReauthentication: auth.requestKeywordReauthentication,
    openSetupForAccessError,
    refreshKeywords: refreshAffectedKeywords,
    reloadApps,
    clearSubmittedInput: (submittedKeywords) => setAddInput((current) => {
      const currentKeywords = sanitizeKeywords(current.split(","));
      return areKeywordListsEqual(currentKeywords, submittedKeywords) ? "" : current;
    }),
    showFeedback: feedback.showFeedback,
  });
  const authCheckLoadingText = auth.authModalOpen ? "" : keywordActions.signInProgress;
  const refreshBanner = refresh.getBanner(authCheckLoadingText !== "");
  const isKeywordMutationBlockedByStartupReauth = refresh.blockedBySignIn;
  const keywordActionsBlocked = isInitialLoad || isKeywordMutationBlockedByStartupReauth || keywordActions.signingIn;
  const effectiveLoadingText = keywordActions.requestProgress || feedback.loadingText || (
    isInitialLoad ? "Loading dashboard..." : authCheckLoadingText
  );
  const addButtonLabel = isCompactLayout ? "Add" : "Add Keywords";
  const retryFailedButtonLabel = keywordActions.retryRunning
    ? "Refreshing failed keywords"
    : `Refresh failed keywords (${failedKeywordCount})`;
  const showKeywordPagination = keywordTotalPages > 1;
  const keywordPageLabel = keywordView?.page ?? 1;

  const onSelectRow = (rowKeyword: string, rowIndex: number, event: React.MouseEvent<HTMLTableRowElement>) => {
    closeMenu();
    onSelectKeywordRow(rowKeyword, rowIndex, event);
  };

  const deleteKeywordsFromApp = useCallback(
    async (target: KeywordSelectionTarget) => {
      try {
        const count = target.keywords.length;
        setErrorText("");
        setSuccessText("");
        setLoadingText(`Deleting ${count} keyword${count === 1 ? "" : "s"}...`);
        const { removedCount, skippedCount } = await deleteKeywords(target);
        setSuccessText(`Deleted ${removedCount} keyword${removedCount === 1 ? "" : "s"}.${keywordSkipMessage(skippedCount)}`);
        await reloadApps();
      } catch (error) {
        setErrorText(toActionableErrorMessage(error, "Failed to delete keywords"));
      } finally {
        setLoadingText("");
      }
    },
    [reloadApps, deleteKeywords, setErrorText, setLoadingText, setSuccessText]
  );

  const onContextDelete = useCallback(
    async (selected: string[]) => {
      const target = captureSelection(selected);
      const label = formatKeywordDeleteLabel(selected);
      if (!window.confirm(`Delete ${label} from ${selectedAppName}?`)) return;
      await deleteKeywordsFromApp(target);
    },
    [deleteKeywordsFromApp, captureSelection, selectedAppName]
  );

  const onToggleKeywordFavorite = async (target: KeywordRowTarget, isFavorite: boolean) => {
    setErrorText("");
    try {
      await keywordTable.saveFavorite(target, isFavorite);
    } catch (error) {
      setErrorText(toActionableErrorMessage(error, "Failed to update keyword favorite status"));
    }
  };

  const onContextCopy = useCallback(async (selected: string[]) => {
    try {
      setErrorText("");
      setSuccessText("");
      await copyTextToClipboard(selected.join(","));
      setSuccessText(
        `Copied ${selected.length} keyword${selected.length === 1 ? "" : "s"} as comma-separated text.`
      );
    } catch (error) {
      setErrorText(toActionableErrorMessage(error, "Failed to copy keywords"));
    }
  }, [setErrorText, setSuccessText]);

  useEffect(() => {
    if (notesEditor) return;
    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const element = target;
      const tag = element.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return true;
      if (element.isContentEditable) return true;
      return element.closest("[contenteditable='true']") != null;
    };
    const onCopy = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const selected = visibleSelection;
      if (selected.length === 0) return;
      const payload = selected.join(",");
      event.preventDefault();
      if (event.clipboardData) {
        event.clipboardData.setData("text/plain", payload);
        setErrorText("");
        setSuccessText(
          `Copied ${selected.length} keyword${selected.length === 1 ? "" : "s"} as comma-separated text.`
        );
        return;
      }
      void onContextCopy(selected);
    };

    const onPaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const pasted = event.clipboardData?.getData("text")?.trim() ?? "";
      if (!pasted) return;
      event.preventDefault();
      setAddInput((prev) => {
        const existing = prev.trim();
        if (!existing) return pasted;
        return existing.endsWith(",") ? `${existing} ${pasted}` : `${existing}, ${pasted}`;
      });
      addKeywordsInputRef.current?.focus();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.repeat) return;
      const isDeleteKey =
        event.key === "Delete" ||
        event.key === "Del" ||
        event.key === "Backspace" ||
        event.code === "Delete" ||
        event.code === "Backspace" ||
        event.keyCode === 46 ||
        event.keyCode === 8;
      if (!isDeleteKey) return;
      const selected = visibleSelection;
      if (selected.length === 0) return;
      if (isEditableTarget(event.target)) {
        const active = event.target as HTMLInputElement | HTMLTextAreaElement;
        const tag = active?.tagName?.toLowerCase();
        if (tag === "input" || tag === "textarea") {
          const value = typeof active.value === "string" ? active.value : "";
          const hasTextSelection =
            typeof active.selectionStart === "number" &&
            typeof active.selectionEnd === "number" &&
            active.selectionEnd > active.selectionStart;
          if (value.length > 0 || hasTextSelection) return;
        }
      }
      event.preventDefault();
      void onContextDelete(selected);
    };

    document.addEventListener("copy", onCopy);
    document.addEventListener("paste", onPaste);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("paste", onPaste);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [notesEditor, onContextCopy, onContextDelete, setErrorText, setSuccessText, visibleSelection]);


  const onContextMenuOpen = (event: React.MouseEvent<HTMLTableRowElement>, rowKeyword: string) => {
    event.preventDefault();
    event.stopPropagation();
    const selected = selectForContext(rowKeyword);
    const position = clampFloatingPosition(
      event.clientX, event.clientY, KEYWORD_ACTION_MENU_SIZE.width, KEYWORD_ACTION_MENU_SIZE.height
    );
    setMenu({
      kind: "actions",
      ...position,
      keywords: selected,
      appName: selectedAppName,
      target: captureSelection(selected),
    });
  };

  const onForceRefresh = (target: KeywordSelectionTarget) => {
    closeMenu();
    if (target.keywords.length === 0 || keywordActions.forceRefreshBusy) return;
    if (isKeywordMutationBlockedByStartupReauth) {
      setErrorText("Finish Apple reauthentication before refreshing keywords.");
      return;
    }
    void keywordActions.submit({ kind: "force-refresh", target });
  };

  const onAddKeywords = (event: React.FormEvent) => {
    event.preventDefault();
    if (isKeywordMutationBlockedByStartupReauth) {
      setErrorText("Finish Apple reauthentication before adding or retrying keywords.");
      return;
    }
    if (keywordActionsBlocked || keywordActions.addBusy) return;
    const normalizedKeywords = sanitizeKeywords(addInput.split(","));

    if (normalizedKeywords.length === 0) {
      setErrorText("Please add at least one keyword.");
      return;
    }
    if (normalizedKeywords.length > ASO_MAX_KEYWORDS) {
      setErrorText(ASO_MAX_KEYWORDS_PER_REQUEST_ERROR);
      return;
    }

    const existingKeywords = new Set(keywords.map((row) => row.keyword.trim().toLowerCase()));
    const kwsToAdd = normalizedKeywords.filter((keyword) => !existingKeywords.has(keyword));

    if (kwsToAdd.length === 0) {
      setErrorText("");
      setSuccessText("");
      setAddInput("");
      return;
    }

    void keywordActions.submit({
      kind: "add",
      target: {
        ...keywordScope,
        keywords: kwsToAdd,
        inputKeywords: normalizedKeywords,
      },
    });
  };

  const onRetryFailedKeywords = () => {
    if (keywordActionsBlocked || keywordActions.retryBusy || failedKeywordCount <= 0) return;
    void keywordActions.submit({
      kind: "retry",
      target: {
        ...keywordScope,
        failedCount: failedKeywordCount,
      },
    });
  };

  return (
    <>
      <main className="main">
        <PackageUpdateNotice />
        <Card className="add-card">
          <form id="add-form" className="add-form" onSubmit={onAddKeywords}>
            <div className="onboarding-target-slot add-keywords-slot">
              <Input
                ref={addKeywordsInputRef}
                id="add-keywords"
                type="text"
                className={highlightAddKeywords ? "onboarding-highlight" : ""}
                placeholder="Add keywords (comma-separated)"
                value={addInput}
                onChange={(e) => setAddInput(e.target.value)}
              />
            </div>
            <Button
              id="add-submit"
              type="submit"
              aria-label={addButtonLabel}
              disabled={keywordActionsBlocked || keywordActions.addBusy}
            >
              <span className={`add-submit-label ${keywordActions.addBusy ? "is-loading" : ""}`}>{addButtonLabel}</span>
              <span className={`button-loading-spinner ${keywordActions.addBusy ? "visible" : ""}`} aria-hidden="true" />
            </Button>
            {failedKeywordCount > 0 ? (
              <Button
                id="retry-failed-submit"
                className="retry-failed-button"
                type="button"
                variant="ghost"
                disabled={keywordActionsBlocked || keywordActions.retryBusy}
                onClick={onRetryFailedKeywords}
              >
                {retryFailedButtonLabel}
              </Button>
            ) : null}
            <StatusBanners feedback={feedback} loadingText={effectiveLoadingText} />
          </form>
        </Card>

        <Card className="top-toolbar">
          <div
            className={`startup-refresh-status ${refreshBanner ? "visible" : ""} ${
              refreshBanner?.tone === "error" ? "error" : ""
            }`}
          >
            <p
              className="startup-refresh-status-copy"
              role="status"
              title={refreshBanner?.text}
            >
              {refreshBanner?.text}
            </p>
            {refreshBanner?.canRetry ? (
              <Button
                id="startup-refresh-retry"
                className="startup-refresh-action"
                variant="outline"
                size="sm"
                type="button"
                onClick={() => {
                  void refresh.start();
                }}
              >
                Retry Refresh
              </Button>
            ) : null}
          </div>
          <Button
            id="reset-filters"
            className={keywordTable.hasFilters ? "" : "hidden"}
            variant="outline"
            size="sm"
            type="button"
            onClick={keywordTable.resetFilters}
          >
            Reset filters
          </Button>

          <Button
            id="clear-selection"
            className={selectedKeywords.size > 1 ? "" : "hidden"}
            variant="outline"
            size="sm"
            type="button"
            onClick={clearSelection}
          >
            Clear selection ({selectedKeywords.size})
          </Button>

          {keywordView ? (
            <Badge id="stats-pill">
              {keywordTotalCount} keyword{keywordTotalCount === 1 ? "" : "s"}
            </Badge>
          ) : null}
          {showKeywordPagination ? (
            <div className="keyword-pagination" aria-label="Keyword pagination">
              <Button
                id="keywords-page-prev"
                variant="outline"
                size="sm"
                type="button"
                disabled={keywordTable.navigationPage <= 1}
                onClick={() => keywordTable.move(-1)}
              >
                Prev
              </Button>
              <span className="keyword-pagination-label" role="status">
                <span className="keyword-pagination-text" aria-hidden={keywordTable.isChangingPage}>
                  Page {keywordPageLabel} of {keywordTotalPages}
                </span>
                {keywordTable.isChangingPage ? (
                  <span className="button-loading-spinner visible">
                    <span className="keyword-pagination-status-text">Loading keyword page</span>
                  </span>
                ) : null}
              </span>
              <Button
                id="keywords-page-next"
                variant="outline"
                size="sm"
                type="button"
                disabled={keywordTable.navigationPage >= keywordTotalPages}
                onClick={() => keywordTable.move(1)}
              >
                Next
              </Button>
            </div>
          ) : null}
        </Card>

        <Card className="table-card" aria-busy={keywordTable.isLoading}>
          <div className="table-wrap">
            <table>
              <KeywordTableHeader
                filters={keywordTable.filters}
                showRankingColumns={showRankingColumns}
                onSort={keywordTable.sort}
                setRankMin={keywordTable.setRankMin}
                setRankMax={keywordTable.setRankMax}
              />
              <tbody id="keywords-tbody">
                {keywords.map((row, index) => {
                  const isSelected = selectedKeywords.has(row.keyword);
                  const change = getChange(row);
                  return (
                    <tr
                      key={row.keyword}
                      className={isSelected ? "selected" : ""}
                      data-keyword={row.keyword}
                      onClick={(event) => onSelectRow(row.keyword, index, event)}
                      onContextMenu={(event) => onContextMenuOpen(event, row.keyword)}
                    >
                      <td className="col-keyword">
                        <div className="keyword-cell-content">
                          <span className="keyword-cell-label">{row.keyword}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="top-apps-trigger"
                            onClick={(event) => {
                              event.stopPropagation();
                              openDetail("top-apps", row.keyword);
                            }}
                          >
                            Top Apps
                          </Button>
                        </div>
                      </td>
                      <td className="num col-middle">{row.popularity > 0 ? row.popularity : "-"}</td>
                      <td className="num col-middle">
                        {row.keywordStatus === "failed" && (row.failureStage !== "order" || row.difficultyScore == null)
                          ? "-"
                          : row.difficultyScore == null
                            ? "Calculating..."
                            : Math.round(row.difficultyScore)}
                      </td>
                      {showRankingColumns ? (
                        <>
                          <td className="num col-middle">
                            {row.currentPosition == null ? (
                              "-"
                            ) : (
                              <button
                                type="button"
                                className="rank-history-trigger"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openDetail("position-history", row.keyword);
                                }}
                              >
                                {row.currentPosition}
                              </button>
                            )}
                          </td>
                          <td className="col-middle">
                            {change == null ? (
                              "-"
                            ) : (
                              <button
                                type="button"
                                className="rank-history-trigger"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openDetail("position-history", row.keyword);
                                }}
                              >
                                {change === 0 ? (
                                  <span className="delta same">0</span>
                                ) : change < 0 ? (
                                  <span className="delta up">+{Math.abs(change)}</span>
                                ) : (
                                  <span className="delta down">-{Math.abs(change)}</span>
                                )}
                              </button>
                            )}
                          </td>
                        </>
                      ) : null}
                      <td className="num col-middle">{row.appCount ?? "-"}</td>
                      <td className="col-middle">
                        {row.isBrandKeyword ? "✓" : "-"}
                      </td>
                      <td className="col-middle favorite-column">
                        <button
                          type="button"
                          className={`favorite-heart-button ${row.isFavorite ? "is-favorite" : ""}`}
                          aria-label={`${row.isFavorite ? "Unfavorite" : "Favorite"} keyword ${row.keyword}`}
                          aria-pressed={row.isFavorite}
                          disabled={keywordTable.favoriteSaves.has(keywordRecordKey(keywordScope, row.normalizedKeyword, row.associationId))}
                          onClick={(event) => {
                            event.stopPropagation();
                            void onToggleKeywordFavorite({
                              ...keywordScope,
                              keyword: row.normalizedKeyword,
                              associationId: row.associationId,
                            }, !row.isFavorite);
                          }}
                        >
                          <HeartIcon filled={row.isFavorite} />
                        </button>
                      </td>
                      <td className="updated-value">
                        {formatDate(row.addedAt ?? undefined, displayLocale)}
                      </td>
                      <td className="updated-value">
                        {formatDate(row.updatedAt, displayLocale)}
                      </td>
                      <td className="notes-column">
                        <button
                          type="button"
                          className={`keyword-notes-preview ${row.notes ? "" : "is-empty"}`}
                          aria-label={`${row.notes ? "Edit" : "Add"} notes for ${row.keyword}`}
                          aria-haspopup="dialog"
                          onClick={(event) => {
                            event.stopPropagation();
                            setNotesEditor({
                              ...keywordScope,
                              associationId: row.associationId,
                              appName: selectedAppName,
                              keyword: row.keyword,
                              normalizedKeyword: row.normalizedKeyword,
                              notes: row.notes,
                            });
                          }}
                        >
                          {row.notes || "Add notes…"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {keywords.length === 0 && keywordTable.isLoading ? (
              <p className="empty">Loading keywords...</p>
            ) : null}
          </div>
          {keywordTable.error ? (
            <p className="empty" role="alert">{keywordTable.error}</p>
          ) : keywords.length === 0 && !keywordTable.isLoading ? (
            <p id="empty-state" className="empty">{emptyStateText}</p>
          ) : null}
        </Card>
      </main>
      {notesEditor ? (
        <KeywordNotesDialog
          target={notesEditor}
          onClose={() => setNotesEditor((current) => current === notesEditor ? null : current)}
          key={keywordRecordKey(notesEditor, notesEditor.normalizedKeyword, notesEditor.associationId)}
          onSave={keywordTable.saveNotes}
        />
      ) : null}
      {menu?.kind === "actions" ? (
        <KeywordActionMenu
          x={menu.x}
          y={menu.y}
          forceRefreshDisabled={keywordActions.forceRefreshBusy}
          onDismiss={closeMenu}
          onForceRefresh={() => onForceRefresh(menu.target)}
          onCopy={() => {
            closeMenu();
            void onContextCopy(menu.keywords);
          }}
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
          title="Delete keywords?"
          message={`Delete ${formatKeywordDeleteLabel(menu.keywords)} from ${menu.appName}?`}
          onCancel={closeMenu}
          onConfirm={() => {
            closeMenu();
            void deleteKeywordsFromApp(menu.target);
          }}
        />
      ) : null}
      {detail?.kind === "top-apps" ? (
        <TopAppsDialog
          key={detail.keyword}
          keyword={detail.keyword}
          country={detail.scope.country}
          displayLocale={displayLocale}
          onClose={closeDetail}
        />
      ) : null}
      {detail?.kind === "position-history" ? (
        <PositionHistoryDialog
          key={detail.keyword}
          keyword={detail.keyword}
          appId={detail.scope.appId}
          country={detail.scope.country}
          displayLocale={displayLocale}
          onClose={closeDetail}
        />
      ) : null}
    </>
  );
}
