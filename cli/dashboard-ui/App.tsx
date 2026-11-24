import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, Input } from "./ui-react";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import {
  DEFAULT_ASO_COUNTRY,
  apiGet,
  apiWrite,
  buildAppStoreUrl,
  buildTopAppRows,
  copyTextToClipboard,
  formatCalendarDate,
  formatCount,
  formatDate,
  formatRatingValue,
  formatSignedNumber,
  getBrowserLocale,
  getChange,
  getIconUrl,
  getNumberDelta,
  roundTo,
  toActionableErrorMessage,
} from "./app-helpers";
import {
  ASO_MAX_KEYWORDS,
  ASO_MAX_KEYWORDS_PER_REQUEST_ERROR,
} from "../shared/aso-keyword-limits";
import { useFiltersSort, type SortDir, type SortKey } from "./hooks/use-filters-sort";
import { useSelection } from "./hooks/use-selection";
import { sanitizeKeywords } from "../domain/keywords/policy";
import { useAuthFlow } from "./hooks/use-auth-flow";
import { usePrimaryAppSetupFlow } from "./hooks/use-primary-app-setup-flow";
import { useAddAppSearch } from "./hooks/use-add-app-search";
import { StatusBanners } from "./components/status-banners";
import { PackageUpdateNotice } from "./components/package-update-notice";
import { AsoPromptDialog } from "./components/aso-prompt-dialog";
import { KeywordActionMenu } from "./components/keyword-action-menu";
import { AddAppDialog } from "./components/add-app-dialog";
import { AppActionMenu } from "./components/app-action-menu";
import { ContextDeleteConfirm } from "./components/context-delete-confirm";
import { KeywordNotesDialog, type KeywordNotesTarget } from "./components/keyword-notes-dialog";
import { NumericFilterMenu, type NumericFilterMenuHandle } from "./components/numeric-filter-menu";
import {
  DASHBOARD_FILTER_BOUNDS,
  DASHBOARD_FILTER_DEFAULTS,
  DASHBOARD_FILTER_OPTIONS,
  DASHBOARD_RANK_OPEN_ENDED_LABEL,
} from "./filter-constants";

const SEARCH_ADS_503_MESSAGE = "Apple Search Ads returned HTTP 503.";

type AppKind = "owned" | "research";

type AppItem = {
  id: string;
  kind: AppKind;
  name: string;
  averageUserRating?: number | null;
  userRatingCount?: number | null;
  previousAverageUserRating?: number | null;
  previousUserRatingCount?: number | null;
  icon?: Record<string, unknown>;
  expiresAt?: string | null;
  lastFetchedAt?: string | null;
  lastKeywordAddedAt?: string | null;
};
type AppDoc = {
  appId: string;
  name: string;
  subtitle?: string;
  averageUserRating?: number | null;
  userRatingCount?: number | null;
  previousAverageUserRating?: number | null;
  previousUserRatingCount?: number | null;
  releaseDate?: string | null;
  currentVersionReleaseDate?: string | null;
  icon?: Record<string, unknown>;
  iconArtwork?: { url?: string; [key: string]: unknown };
  artworkUrl100?: string;
  artworkUrl512?: string;
  lastMonthDownloads?: string;
  lastMonthRevenue?: string;
};
type KeywordItem = {
  keyword: string;
  popularity: number | null;
  difficultyScore: number | null;
  isBrandKeyword?: boolean | null;
  isFavorite?: boolean;
  notes?: string;
  appCount: number | null;
  addedAt?: string | null;
  updatedAt?: string;
  keywordStatus?: "ok" | "pending" | "failed";
  orderedAppIds?: string[];
  positions?: Array<{ appId: string; previousPosition: number | null; currentPosition: number | null }>;
};
type KeywordPagedPayload = {
  items: KeywordItem[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  associatedCount: number;
  failedCount: number;
  pendingCount: number;
};
type KeywordDetails = {
  keyword: string;
  appDocs: AppDoc[];
};
type KeywordHistoryPoint = {
  capturedAt: string;
  position: number;
};
type KeywordPositionHistoryPayload = {
  appId: string;
  keyword: string;
  points: KeywordHistoryPoint[];
};
type PositionHistoryHoverPoint = {
  x: number;
  y: number;
  capturedAt: string;
  position: number;
};

type FilterMenuKey = "popularity" | "difficulty" | "brand" | "favorite" | "rank";
type KeywordActionMenuState = {
  x: number;
  y: number;
  keywords: string[];
};
type AppActionMenuState = {
  x: number;
  y: number;
  appId: string;
  appName: string;
};
type DeleteConfirmMenuState =
  | {
      kind: "keywords";
      x: number;
      y: number;
      appId: string;
      appName: string;
      keywords: string[];
    }
  | {
      kind: "app";
      x: number;
      y: number;
      appId: string;
      appName: string;
    };

type AddKeywordsRequestContext = {
  appId: string;
  country: string;
  keywords: string[];
  inputKeywords: string[];
};
type RetryFailedRequestContext = {
  appId: string;
  country: string;
  failedCount: number;
};
type ForceRefreshRequestContext = {
  appId: string;
  country: string;
  keywords: string[];
};
type PendingKeywordAuthResume =
  | ({ kind: "add-keywords" } & AddKeywordsRequestContext)
  | ({ kind: "retry-failed" } & RetryFailedRequestContext)
  | ({ kind: "force-refresh" } & ForceRefreshRequestContext);

type Row = {
  keyword: string;
  popularity: number;
  difficultyScore: number | null;
  isBrandKeyword: boolean | null;
  isFavorite: boolean;
  notes: string;
  appCount: number | null;
  addedAt?: string | null;
  updatedAt?: string;
  previousPosition: number | null;
  currentPosition: number | null;
  keywordStatus: "ok" | "pending" | "failed";
};
type TopAppRow = AppDoc & {
  rank: number;
};

const DEFAULT_SORT_DIRECTION_BY_KEY: Record<SortKey, SortDir> = {
  keyword: "asc",
  popularity: "desc",
  difficulty: "desc",
  appCount: "desc",
  rank: "asc",
  change: "asc",
  addedAt: "desc",
  updatedAt: "desc",
};
const SORT_LABEL_BY_KEY: Record<SortKey, string> = {
  keyword: "Keyword",
  popularity: "Popularity",
  difficulty: "Difficulty",
  appCount: "App Count",
  rank: "Rank",
  change: "Change",
  addedAt: "Added",
  updatedAt: "Updated",
};

const POPULARITY_OPTIONS = DASHBOARD_FILTER_OPTIONS.popularity;
const DIFFICULTY_OPTIONS = DASHBOARD_FILTER_OPTIONS.difficulty;
const BRAND_OPTIONS = DASHBOARD_FILTER_OPTIONS.brand;
const FAVORITE_OPTIONS = DASHBOARD_FILTER_OPTIONS.favorite;
const RANK_OPTIONS = DASHBOARD_FILTER_OPTIONS.rank;

const DEFAULT_MIN_POPULARITY = DASHBOARD_FILTER_DEFAULTS.minPopularity;
const DEFAULT_MAX_DIFFICULTY = DASHBOARD_FILTER_DEFAULTS.maxDifficulty;
const DEFAULT_BRAND_FILTER = DASHBOARD_FILTER_DEFAULTS.brand;
const DEFAULT_FAVORITE_FILTER = DASHBOARD_FILTER_DEFAULTS.favorite;
const DEFAULT_MIN_RANK = DASHBOARD_FILTER_DEFAULTS.minRank;
const DEFAULT_MAX_RANK = DASHBOARD_FILTER_DEFAULTS.maxRank;
const TOP_APPS_DIALOG_LIMIT = 10;
const SELECTED_APP_STORAGE_KEY = "aso-dashboard:selected-app-id";
const MOBILE_BREAKPOINT = "(max-width: 980px)";
const STATUS_MESSAGE_TIMEOUT_MS = 4000;
const STARTUP_REFRESH_STATUS_POLL_INTERVAL_SECONDS = 10;
const SIDEBAR_SELECTION_CONTROL_SELECTOR = ".app-id-copy-target, .app-id-copy-icon";
const KEYWORDS_PAGE_SIZE = 100;
const POSITION_HISTORY_CHART_WIDTH = 760;
const POSITION_HISTORY_CHART_HEIGHT = 250;
const POSITION_HISTORY_RANK_MIN = 1;
const POSITION_HISTORY_RANK_MAX = 200;
const POSITION_HISTORY_RANK_TICKS = [25, 50, 75, 100, 125, 150, 175, 200];
const POSITION_HISTORY_CHART_PADDING = {
  top: 14,
  right: 44,
  bottom: 34,
  left: 18,
};
const FLOATING_MENU_PADDING = 8;
const APP_ACTION_MENU_SIZE = { width: 170, height: 58 };
const KEYWORD_ACTION_MENU_SIZE = { width: 190, height: 134 };
const DELETE_CONFIRM_MENU_SIZE = { width: 300, height: 156 };

function clampFloatingPosition(x: number, y: number, width: number, height: number) {
  const maxX = Math.max(
    FLOATING_MENU_PADDING,
    window.innerWidth - width - FLOATING_MENU_PADDING
  );
  const maxY = Math.max(
    FLOATING_MENU_PADDING,
    window.innerHeight - height - FLOATING_MENU_PADDING
  );
  return {
    x: Math.min(Math.max(x, FLOATING_MENU_PADDING), maxX),
    y: Math.min(Math.max(y, FLOATING_MENU_PADDING), maxY),
  };
}

function formatKeywordDeleteLabel(keywords: string[]) {
  return keywords.length === 1 ? `"${keywords[0]}"` : `${keywords.length} keywords`;
}

function areKeywordListsEqual(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  return a.every((keyword, index) => keyword === b[index]);
}

type StartupRefreshStatus =
  | "idle"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

type StartupRefreshStatusPayload = {
  status: StartupRefreshStatus;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  requiresReauthentication: boolean;
  stopRequested?: boolean;
  counters: {
    eligibleKeywordCount: number;
    refreshedKeywordCount: number;
    failedKeywordCount: number;
  };
};

type DashboardSettings = {
  includeResearchAppsInKeywordRefresh: boolean;
  refreshMode: "startup" | "manual";
};

const DEFAULT_DASHBOARD_SETTINGS: DashboardSettings = {
  includeResearchAppsInKeywordRefresh: true,
  refreshMode: "startup",
};

type AddedAppPayload = {
  id: string;
  name: string;
};

function FilterIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M8 9h8M7 12h5M14 12h3M9 15h8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <circle cx="13" cy="12" r="1.1" fill="currentColor" />
    </svg>
  );
}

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

function HeartIcon({ filled }: { filled: boolean }) {
  return (
    <span aria-hidden="true" className="favorite-heart-icon">
      {filled ? "♥" : "♡"}
    </span>
  );
}

function OpenInNewTabIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M14 5h5v5M13 11l6-6"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="5" y="8" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.8" />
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

export function App() {
  const [apps, setApps] = useState<AppItem[]>([]);
  const [selectedAppId, setSelectedAppId] = useState(() => {
    if (typeof window === "undefined") return DEFAULT_RESEARCH_APP_ID;
    try {
      return (
        localStorage.getItem(SELECTED_APP_STORAGE_KEY) || DEFAULT_RESEARCH_APP_ID
      );
    } catch {
      return DEFAULT_RESEARCH_APP_ID;
    }
  });
  const [keywords, setKeywords] = useState<Row[]>([]);
  const [notesEditor, setNotesEditor] = useState<KeywordNotesTarget | null>(null);
  const [keywordPage, setKeywordPage] = useState(1);
  const [keywordTotalCount, setKeywordTotalCount] = useState(0);
  const [keywordTotalPages, setKeywordTotalPages] = useState(1);
  const [associatedKeywordCount, setAssociatedKeywordCount] = useState(0);
  const [pendingKeywordCount, setPendingKeywordCount] = useState(0);
  const [failedKeywordCount, setFailedKeywordCount] = useState(0);
  const [favoriteMutationKeywords, setFavoriteMutationKeywords] = useState<Set<string>>(
    () => new Set()
  );
  const [openFilterMenu, setOpenFilterMenu] = useState<FilterMenuKey | null>(null);
  const numericFilterMenuRef = useRef<NumericFilterMenuHandle>(null);
  const [keywordActionMenu, setKeywordActionMenu] = useState<KeywordActionMenuState | null>(null);
  const [appActionMenu, setAppActionMenu] = useState<AppActionMenuState | null>(null);
  const [deleteConfirmMenu, setDeleteConfirmMenu] = useState<DeleteConfirmMenuState | null>(null);
  const [researchSectionCollapsed, setResearchSectionCollapsed] = useState(false);

  const [isCompactLayout, setIsCompactLayout] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.matchMedia(MOBILE_BREAKPOINT).matches;
  });
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const [hasCachedData, setHasCachedData] = useState(false);
  const [isAddingKeywords, setIsAddingKeywords] = useState(false);
  const [isRetryingFailedKeywords, setIsRetryingFailedKeywords] = useState(false);
  const [isForceRefreshingKeywords, setIsForceRefreshingKeywords] = useState(false);
  const [isRestartingStartupRefresh, setIsRestartingStartupRefresh] =
    useState(false);
  const [isStoppingStartupRefresh, setIsStoppingStartupRefresh] =
    useState(false);
  const [manualRefreshFeedback, setManualRefreshFeedback] = useState<
    "refreshed" | null
  >(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [dashboardSettings, setDashboardSettings] = useState<DashboardSettings>(
    DEFAULT_DASHBOARD_SETTINGS
  );
  const [isLoadingDashboardSettings, setIsLoadingDashboardSettings] =
    useState(false);
  const [dashboardSettingsError, setDashboardSettingsError] = useState("");
  const [loadingText, setLoadingText] = useState("");
  const [errorText, setErrorText] = useState("");
  const [successText, setSuccessText] = useState("");
  const [copiedAppId, setCopiedAppId] = useState<string | null>(null);
  const [addInput, setAddInput] = useState("");
  const [isAddingApp, setIsAddingApp] = useState(false);
  const [topAppsKeyword, setTopAppsKeyword] = useState<string | null>(null);
  const [topAppsRows, setTopAppsRows] = useState<TopAppRow[]>([]);
  const [topAppsLoading, setTopAppsLoading] = useState(false);
  const [topAppsError, setTopAppsError] = useState("");
  const [positionHistoryKeyword, setPositionHistoryKeyword] = useState<string | null>(
    null
  );
  const [positionHistoryPoints, setPositionHistoryPoints] = useState<
    KeywordHistoryPoint[]
  >([]);
  const [positionHistoryLoading, setPositionHistoryLoading] = useState(false);
  const [positionHistoryError, setPositionHistoryError] = useState("");
  const [positionHistoryHoverPoint, setPositionHistoryHoverPoint] =
    useState<PositionHistoryHoverPoint | null>(null);
  const [startupRefreshState, setStartupRefreshState] =
    useState<StartupRefreshStatusPayload | null>(null);
  const [displayLocale] = useState(() => getBrowserLocale());
  const isInitializedRef = useRef(false);
  const addKeywordsInputRef = useRef<HTMLInputElement | null>(null);
  const keywordLoadRequestIdRef = useRef(0);
  const keywordQueryKeyRef = useRef<string | null>(null);
  const selectedAppIdRef = useRef(selectedAppId);
  const startupAppSyncAtRef = useRef<string | null>(null);
  const resumeStartupRefreshAfterAuthRef = useRef(false);
  const startupRefreshAuthAttemptKeyRef = useRef<string | null>(null);
  const manualRefreshFeedbackPendingRef = useRef(false);
  const pendingKeywordAuthResumeRef = useRef<PendingKeywordAuthResume | null>(null);
  const keywordAuthResumeInFlightRef = useRef(false);

  const appById = useMemo(
    () => new Map(apps.map((app) => [app.id, app])),
    [apps]
  );
  const selectedApp = appById.get(selectedAppId);
  const selectedAppName =
    selectedApp?.name ??
    (selectedAppId === DEFAULT_RESEARCH_APP_ID ? "Research" : selectedAppId);
  const isSelectedAppResearch = selectedApp?.kind === "research";
  const showRankingColumns = !isSelectedAppResearch;
  const {
    keywordFilter,
    setKeywordFilter,
    maxDifficulty,
    setMaxDifficulty,
    minPopularity,
    setMinPopularity,
    customMinPopularity,
    setCustomMinPopularity,
    customMaxDifficulty,
    setCustomMaxDifficulty,
    brandFilter,
    setBrandFilter,
    favoriteFilter,
    setFavoriteFilter,
    minRank,
    setMinRank,
    maxRank,
    setMaxRank,
    sortBy,
    setSortBy,
    sortDir,
    setSortDir,
    filteredRows,
  } = useFiltersSort({
    keywords,
    showRankingColumns,
    mode: "server",
  });
  const {
    selectedKeywords,
    setSelectedKeywords,
    setSelectionAnchor,
    onSelectRow: onSelectKeywordRow,
  } = useSelection({
    keywords,
    filteredRows,
  });
  const {
    authModalOpen,
    authStatus,
    authStatusError,
    isStartingAuth,
    isSubmittingAuthPrompt,
    authPendingPrompt,
    setPendingAddContext,
    openAuthModalForPendingAdd,
    openAuthModalForRetryFailed,
    openAuthModalForForceRefresh,
    requestStartupRefreshReauthentication,
    startReauthentication,
    submitAuthPromptResponse,
    authCheckLoadingText,
    isAddKeywordsAuthBusy,
    isRetryFailedAuthBusy,
    isForceRefreshAuthBusy,
    authStatusLabel,
    activeAuthContext,
    canStartReauth,
    showReauthButton,
  } = useAuthFlow({
    isAddingKeywords,
    isRetryingFailedKeywords,
    isForceRefreshingKeywords,
  });
  const {
    setupStatusError,
    setupPendingPrompt,
    isStartingSetup,
    isSubmittingSetupPrompt,
    setupModalOpen,
    startSetup,
    submitSetupPromptResponse,
    openSetupModalForPrimaryAppAccessError,
  } = usePrimaryAppSetupFlow();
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
  const researchApps = apps.filter((app) => app.kind === "research");
  const ownedApps = apps.filter((app) => app.kind === "owned");
  const existingOwnedAppIds = useMemo(
    () => new Set(ownedApps.map((app) => app.id)),
    [ownedApps]
  );
  const emptyStateText =
    associatedKeywordCount === 0
      ? "No keywords yet for this app."
      : "No keywords match the current search/filters.";
  const hasAnyAddedNonDefaultApp = useMemo(
    () => apps.some((app) => app.id !== DEFAULT_RESEARCH_APP_ID),
    [apps]
  );
  const hasAnyAddedKeyword = useMemo(
    () => apps.some((app) => Boolean(app.lastKeywordAddedAt)),
    [apps]
  );
  const isKeywordMutationBlockedByStartupReauth =
    startupRefreshState?.requiresReauthentication === true;

  const resolveManualRefreshFeedback = useCallback(
    (refreshState: StartupRefreshStatusPayload): void => {
      if (!manualRefreshFeedbackPendingRef.current) return;
      if (refreshState.status === "completed") {
        manualRefreshFeedbackPendingRef.current = false;
        setManualRefreshFeedback("refreshed");
        return;
      }
      if (refreshState.status === "failed" || refreshState.status === "stopped") {
        manualRefreshFeedbackPendingRef.current = false;
      }
    },
    []
  );

  const loadApps = useCallback(async (): Promise<AppItem[]> => {
    const list = await apiGet<AppItem[]>(`/api/apps`);
    setApps(list);
    return list;
  }, []);

  const restartStartupRefresh = useCallback(async (options?: {
    showCompletionFeedback?: boolean;
  }): Promise<void> => {
    const showCompletionFeedback = options?.showCompletionFeedback === true;
    const previousRefreshState = startupRefreshState;
    if (showCompletionFeedback) {
      manualRefreshFeedbackPendingRef.current = true;
      setManualRefreshFeedback(null);
      setStartupRefreshState({
        status: "running",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        lastError: null,
        requiresReauthentication: false,
        stopRequested: false,
        counters: {
          eligibleKeywordCount: 0,
          refreshedKeywordCount: 0,
          failedKeywordCount: 0,
        },
      });
    }
    try {
      setIsRestartingStartupRefresh(true);
      const data = await apiWrite<StartupRefreshStatusPayload>(
        "POST",
        "/api/aso/refresh/start",
        {}
      );
      setStartupRefreshState(data);
      if (showCompletionFeedback) {
        resolveManualRefreshFeedback(data);
      }
    } catch (error) {
      if (showCompletionFeedback) {
        manualRefreshFeedbackPendingRef.current = false;
        setStartupRefreshState(previousRefreshState);
      }
      setErrorText(
        toActionableErrorMessage(error, "Failed to restart background refresh")
      );
    } finally {
      setIsRestartingStartupRefresh(false);
    }
  }, [resolveManualRefreshFeedback, startupRefreshState]);

  const stopStartupRefresh = useCallback(async (): Promise<void> => {
    try {
      setIsStoppingStartupRefresh(true);
      const data = await apiWrite<StartupRefreshStatusPayload>(
        "POST",
        "/api/aso/refresh/stop",
        {}
      );
      setStartupRefreshState(data);
    } catch (error) {
      setErrorText(
        toActionableErrorMessage(error, "Failed to stop background refresh")
      );
    } finally {
      setIsStoppingStartupRefresh(false);
    }
  }, []);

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

  const openDashboardSettings = useCallback(() => {
    setIsSettingsOpen(true);
    void loadDashboardSettings();
  }, [loadDashboardSettings]);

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

  const buildKeywordQueryKey = useCallback((appId: string) => {
    const normalizedKeywordFilter = keywordFilter.trim().toLowerCase();
    const normalizedMinRank = showRankingColumns ? minRank : DEFAULT_MIN_RANK;
    const normalizedMaxRank = showRankingColumns ? maxRank : DEFAULT_MAX_RANK;
    return [
      appId,
      normalizedKeywordFilter,
      String(minPopularity),
      String(maxDifficulty),
      brandFilter,
      favoriteFilter,
      String(normalizedMinRank),
      String(normalizedMaxRank),
      sortBy,
      sortDir,
    ].join("|");
  }, [
    brandFilter,
    favoriteFilter,
    keywordFilter,
    maxDifficulty,
    maxRank,
    minPopularity,
    minRank,
    showRankingColumns,
    sortBy,
    sortDir,
  ]);

  const keywordQueryKey = useMemo(
    () => buildKeywordQueryKey(selectedAppId),
    [buildKeywordQueryKey, selectedAppId]
  );

  const loadKeywords = useCallback(async (appId: string, requestedPage: number = 1) => {
    const requestId = ++keywordLoadRequestIdRef.current;
    const params = new URLSearchParams({
      country: DEFAULT_ASO_COUNTRY,
      appId,
      page: String(Math.max(1, requestedPage)),
      pageSize: String(KEYWORDS_PAGE_SIZE),
      sortBy,
      sortDir,
      minPopularity: String(minPopularity),
      maxDifficulty: String(maxDifficulty),
      brand: brandFilter,
      favorite: favoriteFilter,
    });
    const trimmedKeywordFilter = keywordFilter.trim();
    if (trimmedKeywordFilter !== "") {
      params.set("keyword", trimmedKeywordFilter);
    }
    if (showRankingColumns) {
      params.set("minRank", String(minRank));
      params.set("maxRank", String(maxRank));
    } else {
      params.set("minRank", String(DEFAULT_MIN_RANK));
      params.set("maxRank", String(DEFAULT_MAX_RANK));
    }

    const data = await apiGet<KeywordPagedPayload>(
      `/api/aso/keywords?${params.toString()}`
    );
    if (requestId !== keywordLoadRequestIdRef.current) return;

    const rows = (data.items ?? []).map((item) => {
      const p = (item.positions ?? []).find((x) => x.appId === appId);
      const keywordStatus =
        item.keywordStatus ?? (item.difficultyScore == null ? "pending" : "ok");
      return {
        keyword: item.keyword,
        popularity: item.popularity ?? 0,
        difficultyScore: item.difficultyScore,
        isBrandKeyword: item.isBrandKeyword ?? null,
        isFavorite: item.isFavorite === true,
        notes: item.notes ?? "",
        appCount: item.appCount,
        addedAt: item.addedAt,
        updatedAt: item.updatedAt,
        previousPosition: p?.previousPosition ?? null,
        currentPosition: p?.currentPosition ?? null,
        keywordStatus,
      } satisfies Row;
    });

    setKeywords(rows);
    setKeywordPage((prev) => {
      const nextPage = Math.max(1, data.page ?? requestedPage);
      return prev === nextPage ? prev : nextPage;
    });
    setKeywordTotalCount(Math.max(0, data.totalCount ?? rows.length));
    setKeywordTotalPages(Math.max(1, data.totalPages ?? 1));
    setAssociatedKeywordCount(
      typeof data.associatedCount === "number"
        ? Math.max(0, data.associatedCount)
        : Math.max(0, data.totalCount ?? rows.length)
    );
    setFailedKeywordCount(
      typeof data.failedCount === "number"
        ? Math.max(0, data.failedCount)
        : rows.filter((row) => row.keywordStatus === "failed").length
    );
    setPendingKeywordCount(
      typeof data.pendingCount === "number"
        ? Math.max(0, data.pendingCount)
        : rows.filter((row) => row.keywordStatus === "pending").length
    );
  }, [
    brandFilter,
    favoriteFilter,
    keywordFilter,
    maxDifficulty,
    minPopularity,
    minRank,
    maxRank,
    showRankingColumns,
    sortBy,
    sortDir,
  ]);

  useEffect(() => {
    void (async () => {
      try {
        setLoadingText("Loading dashboard...");
        const list = await loadApps();
        setHasCachedData(true);
        let activeAppId = selectedAppIdRef.current;
        if (
          activeAppId === DEFAULT_RESEARCH_APP_ID &&
          !list.some((a) => a.id === activeAppId)
        ) {
          const firstResearch = list.find((a) => a.kind === "research");
          if (firstResearch) {
            activeAppId = firstResearch.id;
            setSelectedAppId(firstResearch.id);
          }
        }
        if (activeAppId !== DEFAULT_RESEARCH_APP_ID && !list.some((a) => a.id === activeAppId)) {
          activeAppId = DEFAULT_RESEARCH_APP_ID;
          setSelectedAppId(DEFAULT_RESEARCH_APP_ID);
        }
        await loadKeywords(activeAppId, 1);
        keywordQueryKeyRef.current = buildKeywordQueryKey(activeAppId);
      } catch (error) {
        setErrorText(toActionableErrorMessage(error, "Failed to load dashboard"));
      } finally {
        isInitializedRef.current = true;
        setIsInitialLoad(false);
        setLoadingText("");
      }
    })();
  }, [loadApps]);

  useEffect(() => {
    selectedAppIdRef.current = selectedAppId;
  }, [selectedAppId]);

  useEffect(() => {
    if (!isInitializedRef.current) return;
    const queryChanged = keywordQueryKeyRef.current !== keywordQueryKey;
    if (queryChanged) {
      keywordQueryKeyRef.current = keywordQueryKey;
      if (keywordPage !== 1) {
        setKeywordPage(1);
        return;
      }
    }

    void loadKeywords(selectedAppId, keywordPage).catch((error) => {
      setErrorText(toActionableErrorMessage(error, "Failed to load keywords"));
    });
  }, [
    keywordPage,
    keywordQueryKey,
    loadKeywords,
    selectedAppId,
  ]);

  useEffect(() => {
    document.title = `ASO Dashboard - ${selectedAppName}`;
  }, [selectedAppName]);

  useEffect(() => {
    try {
      localStorage.setItem(SELECTED_APP_STORAGE_KEY, selectedAppId);
    } catch {
      // no-op
    }
  }, [selectedAppId]);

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

  useEffect(() => {
    if (!startupRefreshState) return;
    if (startupRefreshState.status !== "completed") return;
    if (!startupRefreshState.finishedAt) return;
    if (startupAppSyncAtRef.current === startupRefreshState.finishedAt) return;

    startupAppSyncAtRef.current = startupRefreshState.finishedAt;
    void loadApps().catch(() => {});
  }, [startupRefreshState, loadApps]);

  useEffect(() => {
    if (!startupRefreshState) return;
    if (startupRefreshState.status === "running") {
      setManualRefreshFeedback(null);
      return;
    }
    resolveManualRefreshFeedback(startupRefreshState);
  }, [resolveManualRefreshFeedback, startupRefreshState]);

  useEffect(() => {
    if (!errorText || loadingText !== "") return;
    const timeout = window.setTimeout(() => setErrorText(""), STATUS_MESSAGE_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [errorText, loadingText]);

  useEffect(() => {
    if (!successText || loadingText !== "") return;
    const timeout = window.setTimeout(() => setSuccessText(""), STATUS_MESSAGE_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [successText, loadingText]);

  useEffect(() => {
    if (!manualRefreshFeedback) return;
    const timeout = window.setTimeout(
      () => setManualRefreshFeedback(null),
      STATUS_MESSAGE_TIMEOUT_MS
    );
    return () => window.clearTimeout(timeout);
  }, [manualRefreshFeedback]);

  useEffect(() => {
    if (!copiedAppId) return;
    const timeout = window.setTimeout(() => setCopiedAppId(null), 1500);
    return () => window.clearTimeout(timeout);
  }, [copiedAppId]);

  useEffect(() => {
    if (!openFilterMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".filter-dropdown")) return;
      if (numericFilterMenuRef.current?.applyEdit() === false) {
        event.preventDefault();
        return;
      }
      setOpenFilterMenu(null);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenFilterMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onEscape);
    };
  }, [openFilterMenu]);

  useEffect(() => {
    if (!keywordActionMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".keyword-action-menu")) return;
      setKeywordActionMenu(null);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setKeywordActionMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onEscape);
    };
  }, [keywordActionMenu]);

  useEffect(() => {
    if (!appActionMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".app-action-menu")) return;
      setAppActionMenu(null);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAppActionMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onEscape);
    };
  }, [appActionMenu]);

  useEffect(() => {
    if (!deleteConfirmMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".context-confirm-menu")) return;
      setDeleteConfirmMenu(null);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDeleteConfirmMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onEscape);
    };
  }, [deleteConfirmMenu]);

  useEffect(() => {
    if (!topAppsKeyword) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTopAppsKeyword(null);
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [topAppsKeyword]);

  useEffect(() => {
    if (!positionHistoryKeyword) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPositionHistoryKeyword(null);
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [positionHistoryKeyword]);

  useEffect(() => {
    if (positionHistoryKeyword) return;
    setPositionHistoryHoverPoint(null);
  }, [positionHistoryKeyword]);

  useEffect(() => {
    if (!isSettingsOpen) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsSettingsOpen(false);
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [isSettingsOpen]);

  useEffect(() => {
    const shouldPoll =
      !startupRefreshState ||
      startupRefreshState.status === "idle" ||
      startupRefreshState.status === "running";
    if (!shouldPoll) return;
    if (isRestartingStartupRefresh) return;

    let isActive = true;
    let intervalId: number | null = null;

    const pollStatus = async (): Promise<void> => {
      try {
        const data = await apiGet<StartupRefreshStatusPayload>(
          "/api/aso/refresh-status"
        );
        if (!isActive) return;
        setStartupRefreshState(data);
        if (
          intervalId != null &&
          data.status !== "idle" &&
          data.status !== "running"
        ) {
          window.clearInterval(intervalId);
          intervalId = null;
        }
      } catch {
        if (!isActive) return;
      }
    };

    void pollStatus();
    intervalId = window.setInterval(() => {
      void pollStatus();
    }, STARTUP_REFRESH_STATUS_POLL_INTERVAL_SECONDS * 1000);

    return () => {
      isActive = false;
      if (intervalId != null) {
        window.clearInterval(intervalId);
      }
    };
  }, [isRestartingStartupRefresh, startupRefreshState?.status]);

  const hasPendingDifficulty = pendingKeywordCount > 0;

  const copyAppId = useCallback(async (appId: string) => {
    try {
      await navigator.clipboard.writeText(appId);
      setCopiedAppId(appId);
    } catch {
      setErrorText("Failed to copy app ID.");
    }
  }, []);

  const selectSidebarApp = useCallback((appId: string) => {
    if (selectedAppId === appId) return;
    setAppActionMenu(null);
    setKeywordPage(1);
    setDeleteConfirmMenu(null);
    setSelectedAppId(appId);
    setSelectedKeywords(new Set());
    setSelectionAnchor(null);
  }, [selectedAppId, setSelectionAnchor]);

  const onSidebarAppClickCapture = useCallback(
    (event: React.MouseEvent<HTMLElement>, appId: string) => {
      if (isSidebarSelectionControlTarget(event.target)) return;
      selectSidebarApp(appId);
    },
    [selectSidebarApp]
  );

  useEffect(() => {
    if (!hasPendingDifficulty) return;
    const id = window.setInterval(() => {
      void loadKeywords(selectedAppId, keywordPage).catch(() => {});
    }, 3000);
    return () => window.clearInterval(id);
  }, [hasPendingDifficulty, loadKeywords, keywordPage, selectedAppId]);

  const onSelectRow = (
    rowKeyword: string,
    rowIndex: number,
    event: React.MouseEvent<HTMLTableRowElement>
  ) => {
    setAppActionMenu(null);
    setKeywordActionMenu(null);
    setDeleteConfirmMenu(null);
    onSelectKeywordRow(rowKeyword, rowIndex, event);
  };

  const deleteKeywordsFromApp = useCallback(
    async (appId: string, selected: string[]) => {
      try {
        setErrorText("");
        setSuccessText("");
        setLoadingText(`Deleting ${selected.length} keyword${selected.length === 1 ? "" : "s"}...`);
        await apiWrite("DELETE", "/api/aso/keywords", {
          appId,
          keywords: selected,
          country: DEFAULT_ASO_COUNTRY,
        });
        setSelectedKeywords(new Set());
        setSelectionAnchor(null);
        setSuccessText(`Deleted ${selected.length} keyword${selected.length === 1 ? "" : "s"}.`);
        await loadApps();
        await loadKeywords(selectedAppIdRef.current, keywordPage);
      } catch (error) {
        setErrorText(toActionableErrorMessage(error, "Failed to delete keywords"));
      } finally {
        setLoadingText("");
      }
    },
    [keywordPage, loadApps, loadKeywords, setSelectionAnchor]
  );

  const onContextDelete = useCallback(
    async (selected: string[]) => {
      const label = formatKeywordDeleteLabel(selected);
      if (!window.confirm(`Delete ${label} from ${selectedAppName}?`)) return;
      await deleteKeywordsFromApp(selectedAppId, selected);
    },
    [deleteKeywordsFromApp, selectedAppId, selectedAppName]
  );

  const onToggleKeywordFavorite = useCallback(
    async (rowKeyword: string, nextIsFavorite: boolean) => {
      setErrorText("");
      setFavoriteMutationKeywords((prev) => {
        const next = new Set(prev);
        next.add(rowKeyword);
        return next;
      });
      try {
        await apiWrite("POST", "/api/aso/keywords/favorite", {
          appId: selectedAppId,
          keyword: rowKeyword,
          isFavorite: nextIsFavorite,
          country: DEFAULT_ASO_COUNTRY,
        });
        setKeywords((prev) =>
          prev.map((row) =>
            row.keyword === rowKeyword ? { ...row, isFavorite: nextIsFavorite } : row
          )
        );
        await loadKeywords(selectedAppId, keywordPage);
      } catch (error) {
        setErrorText(
          toActionableErrorMessage(error, "Failed to update keyword favorite status")
        );
      } finally {
        setFavoriteMutationKeywords((prev) => {
          const next = new Set(prev);
          next.delete(rowKeyword);
          return next;
        });
      }
    },
    [keywordPage, loadKeywords, selectedAppId]
  );

  const deleteSidebarApp = useCallback(
    async (appId: string, appName: string) => {
      try {
        setErrorText("");
        setSuccessText("");
        setLoadingText(`Deleting "${appName}"...`);
        await apiWrite("DELETE", "/api/apps", { appId });
        setAppActionMenu(null);
        setSelectedKeywords(new Set());
        setSelectionAnchor(null);

        const list = await loadApps();
        let nextSelectedAppId = selectedAppIdRef.current;
        if (!list.some((app) => app.id === nextSelectedAppId) || nextSelectedAppId === appId) {
          const fallbackApp =
            list.find((app) => app.id === DEFAULT_RESEARCH_APP_ID) ??
            list.find((app) => app.kind === "research") ??
            list[0];
          nextSelectedAppId = fallbackApp?.id ?? DEFAULT_RESEARCH_APP_ID;
          setSelectedAppId(nextSelectedAppId);
        }
        await loadKeywords(nextSelectedAppId, 1);
        setSuccessText(`Deleted "${appName}".`);
      } catch (error) {
        setErrorText(toActionableErrorMessage(error, "Failed to delete app"));
      } finally {
        setLoadingText("");
      }
    },
    [loadApps, loadKeywords]
  );

  const onSidebarAppContextMenuOpen = useCallback(
    (event: React.MouseEvent<HTMLElement>, app: AppItem) => {
      if (app.id === DEFAULT_RESEARCH_APP_ID) return;
      if (isSidebarSelectionControlTarget(event.target)) return;
      event.preventDefault();
      event.stopPropagation();

      const { x, y } = clampFloatingPosition(
        event.clientX,
        event.clientY,
        APP_ACTION_MENU_SIZE.width,
        APP_ACTION_MENU_SIZE.height
      );

      setOpenFilterMenu(null);
      setKeywordActionMenu(null);
      setDeleteConfirmMenu(null);
      setAppActionMenu({
        x,
        y,
        appId: app.id,
        appName: app.name,
      });
    },
    []
  );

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
  }, []);

  const forceRefreshKeywords = useCallback(
    async (
      context: ForceRefreshRequestContext,
      options: { allowAuthResume: boolean } = { allowAuthResume: true }
    ): Promise<boolean> => {
      if (context.keywords.length === 0) return false;
      if (isKeywordMutationBlockedByStartupReauth) {
        setErrorText("Finish Apple reauthentication before refreshing keywords.");
        return false;
      }
      try {
        setIsForceRefreshingKeywords(true);
        setErrorText("");
        setSuccessText("");
        setLoadingText(
          `Force refreshing popularity and difficulty for ${context.keywords.length} keyword${context.keywords.length === 1 ? "" : "s"}...`
        );
        const result = await apiWrite<{
          requestedCount: number;
          succeededCount: number;
          failedCount: number;
          searchAdsUnavailable?: boolean;
        }>("POST", "/api/aso/keywords/force-refresh", {
          appId: context.appId,
          keywords: context.keywords,
          country: context.country,
        });
        if (selectedAppIdRef.current === context.appId) {
          await loadKeywords(context.appId, keywordPage);
        }
        if (result.failedCount === 0) {
          setSuccessText(
            `Force refreshed ${result.succeededCount} keyword${result.succeededCount === 1 ? "" : "s"}.`
          );
        } else {
          const failureSummary = `Force refreshed ${result.succeededCount} of ${result.requestedCount} keywords. ${result.failedCount} failed.`;
          setErrorText(
            result.searchAdsUnavailable
              ? `${failureSummary} ${SEARCH_ADS_503_MESSAGE} Try again later.`
              : failureSummary
          );
        }
        return true;
      } catch (error) {
        if (
          options.allowAuthResume &&
          openAuthModalForForceRefresh(error, context.keywords.length)
        ) {
          pendingKeywordAuthResumeRef.current = {
            kind: "force-refresh",
            ...context,
          };
          return false;
        }
        if (openSetupModalForPrimaryAppAccessError(error)) return false;
        setErrorText(
          toActionableErrorMessage(error, "Failed to force refresh keywords")
        );
        return false;
      } finally {
        setIsForceRefreshingKeywords(false);
        setLoadingText("");
      }
    },
    [
      isKeywordMutationBlockedByStartupReauth,
      keywordPage,
      loadKeywords,
      openAuthModalForForceRefresh,
      openSetupModalForPrimaryAppAccessError,
    ]
  );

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
    const getVisibleSelectedKeywords = (): string[] =>
      filteredRows
        .map((row) => row.keyword)
        .filter((keyword) => selectedKeywords.has(keyword));

    const onCopy = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const selected = getVisibleSelectedKeywords();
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
      const selected = getVisibleSelectedKeywords();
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
  }, [filteredRows, notesEditor, onContextCopy, onContextDelete, selectedKeywords]);

  const getContextSelection = useCallback(
    (rowKeyword: string): string[] => {
      if (selectedKeywords.has(rowKeyword) && selectedKeywords.size > 0) {
        return filteredRows
          .map((row) => row.keyword)
          .filter((keyword) => selectedKeywords.has(keyword));
      }
      return [rowKeyword];
    },
    [filteredRows, selectedKeywords]
  );

  const onContextMenuOpen = useCallback(
    (event: React.MouseEvent<HTMLTableRowElement>, rowKeyword: string) => {
      event.preventDefault();
      event.stopPropagation();

      const selected = getContextSelection(rowKeyword);
      setSelectedKeywords(new Set(selected));
      setSelectionAnchor(rowKeyword);
      setOpenFilterMenu(null);
      setAppActionMenu(null);
      setDeleteConfirmMenu(null);

      const { x, y } = clampFloatingPosition(
        event.clientX,
        event.clientY,
        KEYWORD_ACTION_MENU_SIZE.width,
        KEYWORD_ACTION_MENU_SIZE.height
      );
      setKeywordActionMenu({ x, y, keywords: selected });
    },
    [getContextSelection]
  );

  const onContextAction = useCallback(
    async (action: "force-refresh" | "copy" | "delete") => {
      if (!keywordActionMenu) return;
      const selected = keywordActionMenu.keywords;
      setKeywordActionMenu(null);
      if (action === "force-refresh") {
        await forceRefreshKeywords({
          appId: selectedAppId,
          country: DEFAULT_ASO_COUNTRY,
          keywords: selected,
        });
        return;
      }
      if (action === "copy") {
        await onContextCopy(selected);
        return;
      }
      const { x, y } = clampFloatingPosition(
        keywordActionMenu.x,
        keywordActionMenu.y,
        DELETE_CONFIRM_MENU_SIZE.width,
        DELETE_CONFIRM_MENU_SIZE.height
      );
      setDeleteConfirmMenu({
        kind: "keywords",
        x,
        y,
        appId: selectedAppId,
        appName: selectedAppName,
        keywords: selected,
      });
    },
    [
      forceRefreshKeywords,
      keywordActionMenu,
      onContextCopy,
      selectedAppId,
      selectedAppName,
    ]
  );

  const onAppContextDelete = useCallback(() => {
    if (!appActionMenu) return;
    const { x, y } = clampFloatingPosition(
      appActionMenu.x,
      appActionMenu.y,
      DELETE_CONFIRM_MENU_SIZE.width,
      DELETE_CONFIRM_MENU_SIZE.height
    );
    setAppActionMenu(null);
    setDeleteConfirmMenu({
      kind: "app",
      x,
      y,
      appId: appActionMenu.appId,
      appName: appActionMenu.appName,
    });
  }, [appActionMenu]);

  const onConfirmContextDelete = useCallback(() => {
    if (!deleteConfirmMenu) return;
    const pendingDelete = deleteConfirmMenu;
    setDeleteConfirmMenu(null);
    if (pendingDelete.kind === "keywords") {
      void deleteKeywordsFromApp(pendingDelete.appId, pendingDelete.keywords);
      return;
    }
    void deleteSidebarApp(pendingDelete.appId, pendingDelete.appName);
  }, [deleteConfirmMenu, deleteKeywordsFromApp, deleteSidebarApp]);

  const submitKeywords = useCallback(
    async (
      context: AddKeywordsRequestContext,
      options: { allowAuthResume: boolean } = { allowAuthResume: true }
    ): Promise<boolean> => {
      if (isKeywordMutationBlockedByStartupReauth) {
        setErrorText("Finish Apple reauthentication before adding or retrying keywords.");
        return false;
      }
      try {
        setIsAddingKeywords(true);
        setErrorText("");
        setSuccessText("");
        setLoadingText(
          `Adding ${context.keywords.length} keyword${context.keywords.length === 1 ? "" : "s"}...`
        );
        const result = await apiWrite<{ searchAdsUnavailable?: boolean }>(
          "POST",
          "/api/aso/keywords",
          { appId: context.appId, keywords: context.keywords, country: context.country }
        );
        setAddInput((current) => {
          const currentKeywords = sanitizeKeywords(current.split(","));
          return areKeywordListsEqual(currentKeywords, context.inputKeywords) ? "" : current;
        });
        setSuccessText("");
        if (result?.searchAdsUnavailable) {
          setErrorText(`${SEARCH_ADS_503_MESSAGE} Try again later with Refresh failed keywords.`);
        }
        setPendingAddContext(null);
        await loadApps();
        if (selectedAppIdRef.current === context.appId) {
          if (keywordPage === 1) {
            await loadKeywords(context.appId, 1);
          } else {
            setKeywordPage(1);
          }
        }
        return true;
      } catch (error) {
        if (options.allowAuthResume && openAuthModalForPendingAdd(error, context.keywords)) {
          pendingKeywordAuthResumeRef.current = {
            kind: "add-keywords",
            appId: context.appId,
            country: context.country,
            keywords: context.keywords,
            inputKeywords: context.inputKeywords,
          };
          return false;
        }
        if (openSetupModalForPrimaryAppAccessError(error)) return false;
        setErrorText(toActionableErrorMessage(error, "Failed to add keywords"));
        return false;
      } finally {
        setIsAddingKeywords(false);
        setLoadingText("");
      }
    },
    [
      keywordPage,
      loadApps,
      loadKeywords,
      openAuthModalForPendingAdd,
      openSetupModalForPrimaryAppAccessError,
      isKeywordMutationBlockedByStartupReauth,
    ]
  );

  const onAddKeywords = async (event: React.FormEvent) => {
    event.preventDefault();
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

    await submitKeywords({
      appId: selectedAppId,
      country: DEFAULT_ASO_COUNTRY,
      keywords: kwsToAdd,
      inputKeywords: normalizedKeywords,
    });
  };

  const retryFailedKeywords = useCallback(
    async (
      context: RetryFailedRequestContext,
      options: { allowAuthResume: boolean } = { allowAuthResume: true }
    ): Promise<boolean> => {
      if (context.failedCount <= 0) return false;
      if (isKeywordMutationBlockedByStartupReauth) {
        setErrorText("Finish Apple reauthentication before adding or retrying keywords.");
        return false;
      }
      try {
        setIsRetryingFailedKeywords(true);
        setErrorText("");
        setSuccessText("");
        setLoadingText(
          `Retrying ${context.failedCount} failed keyword${context.failedCount === 1 ? "" : "s"}...`
        );
        const result = await apiWrite<{
          retriedCount: number;
          succeededCount: number;
          failedCount: number;
          searchAdsUnavailable?: boolean;
        }>("POST", "/api/aso/keywords/retry-failed", {
          appId: context.appId,
          country: context.country,
        });
        if (selectedAppIdRef.current === context.appId) {
          await loadKeywords(context.appId, keywordPage);
        }
        const retriedLabel = `Retried ${result.retriedCount} failed keyword${result.retriedCount === 1 ? "" : "s"}`;
        if (result.retriedCount === 0) {
          setErrorText("No failed keywords were retried. The keyword list has been refreshed.");
        } else if (result.failedCount === 0) {
          setSuccessText(`${retriedLabel}: ${result.succeededCount} succeeded.`);
        } else if (result.searchAdsUnavailable) {
          setErrorText(
            `${retriedLabel}: ${result.succeededCount} succeeded, ${result.failedCount} still failed. ${SEARCH_ADS_503_MESSAGE} Try again later.`
          );
        } else if (result.succeededCount === 0) {
          setErrorText(`${retriedLabel}: none succeeded, ${result.failedCount} still failed.`);
        } else {
          setSuccessText(
            `${retriedLabel}: ${result.succeededCount} succeeded, ${result.failedCount} still failed.`
          );
        }
        return true;
      } catch (error) {
        if (options.allowAuthResume && openAuthModalForRetryFailed(error, context.failedCount)) {
          pendingKeywordAuthResumeRef.current = {
            kind: "retry-failed",
            appId: context.appId,
            country: context.country,
            failedCount: context.failedCount,
          };
          return false;
        }
        if (openSetupModalForPrimaryAppAccessError(error)) return false;
        setErrorText(toActionableErrorMessage(error, "Failed to retry failed keywords"));
        return false;
      } finally {
        setIsRetryingFailedKeywords(false);
        setLoadingText("");
      }
    },
    [
      keywordPage,
      loadKeywords,
      openAuthModalForRetryFailed,
      openSetupModalForPrimaryAppAccessError,
      isKeywordMutationBlockedByStartupReauth,
    ]
  );

  const onRetryFailedKeywords = useCallback(async () => {
    await retryFailedKeywords({
      appId: selectedAppId,
      country: DEFAULT_ASO_COUNTRY,
      failedCount: failedKeywordCount,
    });
  }, [failedKeywordCount, retryFailedKeywords, selectedAppId]);

  useEffect(() => {
    if (authStatus !== "succeeded") return;
    const pendingResume = pendingKeywordAuthResumeRef.current;
    if (!pendingResume) return;
    if (keywordAuthResumeInFlightRef.current) return;

    keywordAuthResumeInFlightRef.current = true;
    void (async () => {
      try {
        if (pendingResume.kind === "add-keywords") {
          await submitKeywords(
            {
              appId: pendingResume.appId,
              country: pendingResume.country,
              keywords: pendingResume.keywords,
              inputKeywords: pendingResume.inputKeywords,
            },
            { allowAuthResume: false }
          );
          return;
        }
        if (pendingResume.kind === "retry-failed") {
          await retryFailedKeywords(
            {
              appId: pendingResume.appId,
              country: pendingResume.country,
              failedCount: pendingResume.failedCount,
            },
            { allowAuthResume: false }
          );
          return;
        }
        await forceRefreshKeywords(
          {
            appId: pendingResume.appId,
            country: pendingResume.country,
            keywords: pendingResume.keywords,
          },
          { allowAuthResume: false }
        );
      } finally {
        if (pendingKeywordAuthResumeRef.current === pendingResume) {
          pendingKeywordAuthResumeRef.current = null;
        }
        keywordAuthResumeInFlightRef.current = false;
      }
    })();
  }, [authStatus, forceRefreshKeywords, retryFailedKeywords, submitKeywords]);

  useEffect(() => {
    if (authStatus !== "succeeded") return;
    if (!resumeStartupRefreshAfterAuthRef.current) return;
    resumeStartupRefreshAfterAuthRef.current = false;
    void restartStartupRefresh();
  }, [authStatus, restartStartupRefresh]);

  useEffect(() => {
    if (!startupRefreshState) return;
    if (startupRefreshState.status !== "failed") return;
    if (!startupRefreshState.requiresReauthentication) return;

    const attemptKey =
      startupRefreshState.finishedAt ??
      startupRefreshState.startedAt ??
      startupRefreshState.lastError ??
      "startup-refresh-auth-required";
    if (startupRefreshAuthAttemptKeyRef.current === attemptKey) return;

    startupRefreshAuthAttemptKeyRef.current = attemptKey;
    resumeStartupRefreshAfterAuthRef.current = true;
    requestStartupRefreshReauthentication();
  }, [requestStartupRefreshReauthentication, startupRefreshState]);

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
      const addedIds: string[] = [];
      const succeededKeys: string[] = [];
      const failedErrors: unknown[] = [];

      for (const candidate of selectedAddCandidateList) {
        try {
          if (candidate.type === "app") {
            const appId = (candidate.appId ?? "").trim();
            if (!/^\d+$/.test(appId)) {
              throw new Error("App ID must be numeric.");
            }
            const added = await apiWrite<AddedAppPayload>("POST", "/api/apps", {
              type: "app",
              appId,
            });
            addedIds.push(added.id);
            succeededKeys.push(candidate.key);
            continue;
          }

          const name = (candidate.name ?? "").trim();
          if (!name) {
            throw new Error("Research name is required.");
          }
          const added = await apiWrite<AddedAppPayload>("POST", "/api/apps", {
            type: "research",
            name,
          });
          addedIds.push(added.id);
          succeededKeys.push(candidate.key);
        } catch (error) {
          failedErrors.push(error);
        }
      }

      const list = await loadApps();
      const selectedAddedId = [...addedIds].reverse().find((id) =>
        list.some((app) => app.id === id)
      );
      if (selectedAddedId) {
        setSelectedAppId(selectedAddedId);
        await loadKeywords(selectedAddedId, 1);
      } else {
        await loadKeywords(selectedAppIdRef.current, keywordPage);
      }

      if (failedErrors.length === 0) {
        setSuccessText(`Added ${addedIds.length} item${addedIds.length === 1 ? "" : "s"}.`);
        closeAddAppPopover();
      } else {
        removeSelectedCandidates(succeededKeys);
        const failureText = toActionableErrorMessage(
          failedErrors[0],
          "Failed to add selected items"
        );
        if (addedIds.length > 0) {
          setErrorText(
            `Added ${addedIds.length} item${addedIds.length === 1 ? "" : "s"}, ${failedErrors.length} failed. ${failureText}`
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

  const onOpenTopApps = async (rowKeyword: string) => {
    setTopAppsKeyword(rowKeyword);
    setTopAppsRows([]);
    setTopAppsError("");
    setTopAppsLoading(true);
    try {
      const data = await apiGet<KeywordDetails>(
        `/api/aso/top-apps?country=${DEFAULT_ASO_COUNTRY}&keyword=${encodeURIComponent(rowKeyword)}&limit=${TOP_APPS_DIALOG_LIMIT}`
      );
      setTopAppsRows(buildTopAppRows(data));
    } catch (error) {
      setTopAppsError(toActionableErrorMessage(error, "Failed to load top apps"));
    } finally {
      setTopAppsLoading(false);
    }
  };

  const onOpenPositionHistory = async (rowKeyword: string) => {
    setPositionHistoryKeyword(rowKeyword);
    setPositionHistoryPoints([]);
    setPositionHistoryError("");
    setPositionHistoryHoverPoint(null);
    setPositionHistoryLoading(true);
    try {
      const data = await apiGet<KeywordPositionHistoryPayload>(
        `/api/aso/keywords/history?country=${DEFAULT_ASO_COUNTRY}&appId=${encodeURIComponent(
          selectedAppId
        )}&keyword=${encodeURIComponent(rowKeyword)}`
      );
      setPositionHistoryPoints(
        (data.points ?? [])
          .filter((point) => Number.isFinite(point.position))
          .map((point) => ({
            capturedAt: point.capturedAt,
            position: Number(point.position),
          }))
      );
    } catch (error) {
      setPositionHistoryError(
        toActionableErrorMessage(error, "Failed to load position history")
      );
    } finally {
      setPositionHistoryLoading(false);
    }
  };

  const onSortHeader = (key: SortKey) => {
    if (sortBy === key) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
      return;
    }
    setSortBy(key);
    setSortDir(DEFAULT_SORT_DIRECTION_BY_KEY[key]);
  };

  const renderSortLabel = (key: SortKey) => {
    const isActive = sortBy === key;
    return (
      <span className={`sort-label ${isActive ? "active" : ""}`}>
        <span>{SORT_LABEL_BY_KEY[key]}</span>
      </span>
    );
  };

  const setRankMinValue = (value: number) => {
    setMinRank(value);
    if (value > maxRank) setMaxRank(value);
  };

  const setRankMaxValue = (value: number) => {
    setMaxRank(value);
    if (value < minRank) setMinRank(value);
  };

  const formatRankValue = (value: number) =>
    value === DEFAULT_MAX_RANK ? DASHBOARD_RANK_OPEN_ENDED_LABEL : String(value);
  const formatBrandFilterValue = (value: "all" | "brand" | "non_brand") => {
    if (value === "brand") return "Brand";
    if (value === "non_brand") return "Non-brand";
    return "All";
  };
  const formatFavoriteFilterValue = (value: "all" | "favorite" | "non_favorite") => {
    if (value === "favorite") return "Favorite";
    if (value === "non_favorite") return "Non-favorite";
    return "All";
  };

  const rankFilterLabel = useMemo(() => {
    const hasMin = minRank !== DEFAULT_MIN_RANK;
    const hasMax = maxRank !== DEFAULT_MAX_RANK;
    if (!hasMin && !hasMax) return null;
    if (hasMin && hasMax) return `${formatRankValue(minRank)}-${formatRankValue(maxRank)}`;
    if (hasMin) return `>${formatRankValue(minRank)}`;
    return `<${formatRankValue(maxRank)}`;
  }, [minRank, maxRank]);

  const positionHistoryChart = useMemo(() => {
    if (positionHistoryPoints.length === 0) return null;
    const sorted = [...positionHistoryPoints]
      .filter((point) => Number.isFinite(point.position))
      .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
    if (sorted.length === 0) return null;

    const chartWidth = POSITION_HISTORY_CHART_WIDTH;
    const chartHeight = POSITION_HISTORY_CHART_HEIGHT;
    const innerWidth =
      chartWidth -
      POSITION_HISTORY_CHART_PADDING.left -
      POSITION_HISTORY_CHART_PADDING.right;
    const innerHeight =
      chartHeight -
      POSITION_HISTORY_CHART_PADDING.top -
      POSITION_HISTORY_CHART_PADDING.bottom;

    const positions = sorted.map((point) => point.position);
    const bestPosition = Math.min(...positions);
    const worstPosition = Math.max(...positions);
    const yRange = POSITION_HISTORY_RANK_MAX - POSITION_HISTORY_RANK_MIN;
    const minTimestamp = Date.parse(sorted[0].capturedAt);
    const maxTimestamp = Date.parse(sorted[sorted.length - 1].capturedAt);
    const xRange = Math.max(1, maxTimestamp - minTimestamp);

    const points = sorted.map((point) => {
      const timestamp = Date.parse(point.capturedAt);
      const x =
        POSITION_HISTORY_CHART_PADDING.left +
        ((timestamp - minTimestamp) / xRange) * innerWidth;
      const clampedPosition = Math.max(
        POSITION_HISTORY_RANK_MIN,
        Math.min(POSITION_HISTORY_RANK_MAX, point.position)
      );
      const y =
        POSITION_HISTORY_CHART_PADDING.top +
        ((clampedPosition - POSITION_HISTORY_RANK_MIN) / yRange) * innerHeight;
      return {
        x,
        y,
        capturedAt: point.capturedAt,
        position: point.position,
      };
    });

    const linePath = points
      .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`)
      .join(" ");

    const yTicks = POSITION_HISTORY_RANK_TICKS.map((rank) => ({
      rank,
      y:
        POSITION_HISTORY_CHART_PADDING.top +
        ((rank - POSITION_HISTORY_RANK_MIN) / yRange) * innerHeight,
    }));

    const monthFormatter = new Intl.DateTimeFormat(displayLocale, { month: "short" });
    const firstMonthStart = Date.UTC(
      new Date(minTimestamp).getUTCFullYear(),
      new Date(minTimestamp).getUTCMonth(),
      1
    );
    const lastMonthStart = Date.UTC(
      new Date(maxTimestamp).getUTCFullYear(),
      new Date(maxTimestamp).getUTCMonth(),
      1
    );
    const monthTicks: Array<{ label: string; x: number }> = [];
    for (let cursor = firstMonthStart; cursor <= lastMonthStart; ) {
      const x =
        POSITION_HISTORY_CHART_PADDING.left +
        ((cursor - minTimestamp) / xRange) * innerWidth;
      monthTicks.push({
        label: monthFormatter.format(new Date(cursor)),
        x: Math.min(
          chartWidth - POSITION_HISTORY_CHART_PADDING.right,
          Math.max(POSITION_HISTORY_CHART_PADDING.left, x)
        ),
      });
      const nextMonth = new Date(cursor);
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
      cursor = nextMonth.getTime();
    }

    return {
      chartWidth,
      chartHeight,
      points,
      linePath,
      yTicks,
      monthTicks,
      bestPosition,
      worstPosition,
    };
  }, [displayLocale, positionHistoryPoints]);

  const positionHistoryTooltip = useMemo(() => {
    if (!positionHistoryChart || !positionHistoryHoverPoint) return null;
    const dateLabel =
      formatCalendarDate(positionHistoryHoverPoint.capturedAt, displayLocale) ??
      positionHistoryHoverPoint.capturedAt;
    const rankLabel = `Rank ${positionHistoryHoverPoint.position}`;
    const width = Math.max(
      110,
      dateLabel.length * 7 + 16,
      rankLabel.length * 7 + 16
    );
    const height = 40;
    const safeTop = 4;
    const safeLeft = 4;
    const safeRight = positionHistoryChart.chartWidth - width - 4;
    const safeBottom = positionHistoryChart.chartHeight - height - 4;
    let x = positionHistoryHoverPoint.x + 12;
    if (x > safeRight) {
      x = positionHistoryHoverPoint.x - width - 12;
    }
    x = Math.max(safeLeft, Math.min(safeRight, x));
    let y = positionHistoryHoverPoint.y - height - 10;
    if (y < safeTop) {
      y = positionHistoryHoverPoint.y + 10;
    }
    y = Math.max(safeTop, Math.min(safeBottom, y));
    return {
      x,
      y,
      width,
      height,
      dateLabel,
      rankLabel,
    };
  }, [displayLocale, positionHistoryChart, positionHistoryHoverPoint]);

  const getFilterLabel = (key: FilterMenuKey): string | null => {
    switch (key) {
      case "popularity":
        return minPopularity !== DEFAULT_MIN_POPULARITY ? `>${minPopularity}` : null;
      case "difficulty":
        return maxDifficulty !== DEFAULT_MAX_DIFFICULTY ? `<${maxDifficulty}` : null;
      case "brand":
        return brandFilter !== DEFAULT_BRAND_FILTER
          ? formatBrandFilterValue(brandFilter)
          : null;
      case "favorite":
        return favoriteFilter !== DEFAULT_FAVORITE_FILTER
          ? formatFavoriteFilterValue(favoriteFilter)
          : null;
      case "rank":
        return rankFilterLabel;
    }
  };

  const renderFilterMenu = (key: FilterMenuKey) => {
    if (key === "popularity") {
      return (
        <NumericFilterMenu
          ref={numericFilterMenuRef}
          label="Minimum popularity"
          options={POPULARITY_OPTIONS}
          bounds={DASHBOARD_FILTER_BOUNDS.minPopularity}
          defaultValue={DEFAULT_MIN_POPULARITY}
          value={minPopularity}
          customValue={customMinPopularity}
          onSaveCustom={setCustomMinPopularity}
          onApply={setMinPopularity}
          onClose={() => setOpenFilterMenu(null)}
        />
      );
    }

    if (key === "difficulty") {
      return (
        <NumericFilterMenu
          ref={numericFilterMenuRef}
          label="Maximum difficulty"
          options={DIFFICULTY_OPTIONS}
          bounds={DASHBOARD_FILTER_BOUNDS.maxDifficulty}
          defaultValue={DEFAULT_MAX_DIFFICULTY}
          value={maxDifficulty}
          customValue={customMaxDifficulty}
          onSaveCustom={setCustomMaxDifficulty}
          onApply={setMaxDifficulty}
          onClose={() => setOpenFilterMenu(null)}
        />
      );
    }

    if (key === "brand") {
      return (
        <div className="filter-menu-content">
          <p className="filter-menu-label">Brand</p>
          <div className="filter-options-vertical">
            {BRAND_OPTIONS.map((option) => (
              <button
                key={option}
                type="button"
                className={option === brandFilter ? "active" : ""}
                onClick={() => {
                  setBrandFilter(option);
                  setOpenFilterMenu(null);
                }}
              >
                {formatBrandFilterValue(option)}
              </button>
            ))}
          </div>
        </div>
      );
    }

    if (key === "favorite") {
      return (
        <div className="filter-menu-content">
          <p className="filter-menu-label">Favorite</p>
          <div className="filter-options-vertical">
            {FAVORITE_OPTIONS.map((option) => (
              <button
                key={option}
                type="button"
                className={option === favoriteFilter ? "active" : ""}
                onClick={() => {
                  setFavoriteFilter(option);
                  setOpenFilterMenu(null);
                }}
              >
                {formatFavoriteFilterValue(option)}
              </button>
            ))}
          </div>
        </div>
      );
    }

    return (
      <div className="filter-menu-content rank-filter-menu">
        <div className="filter-menu-split">
          <div className="filter-menu-section">
            <p className="filter-menu-label">Minimum rank</p>
            <div className="filter-options-vertical">
              {RANK_OPTIONS.map((option) => (
                <button
                  key={`min-${option}`}
                  type="button"
                  className={option === minRank ? "active" : ""}
                  onClick={() => {
                    if (option === minRank) setRankMinValue(DEFAULT_MIN_RANK);
                    else setRankMinValue(option);
                  }}
                >
                  {formatRankValue(option)}
                </button>
              ))}
            </div>
          </div>
          <div className="filter-menu-section">
            <p className="filter-menu-label">Maximum rank</p>
            <div className="filter-options-vertical">
              {RANK_OPTIONS.map((option) => (
                <button
                  key={`max-${option}`}
                  type="button"
                  className={option === maxRank ? "active" : ""}
                  onClick={() => {
                    if (option === maxRank) setRankMaxValue(DEFAULT_MAX_RANK);
                    else setRankMaxValue(option);
                  }}
                >
                  {formatRankValue(option)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderFilterDropdown = (key: FilterMenuKey, label: string) => {
    const applied = getFilterLabel(key);
    const isOpen = openFilterMenu === key;
    return (
      <div
        className={`filter-dropdown ${isOpen ? "open" : ""}`}
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className={`filter-trigger ${applied ? "active" : ""}`}
          aria-label={`${label} filter`}
          aria-expanded={isOpen}
          onClick={(event) => {
            event.stopPropagation();
            if (numericFilterMenuRef.current?.applyEdit() === false) return;
            setOpenFilterMenu((prev) => (prev === key ? null : key));
          }}
        >
          {applied ? <span className="filter-trigger-value">{applied}</span> : <FilterIcon />}
        </button>
        {isOpen ? <div className="filter-dropdown-menu">{renderFilterMenu(key)}</div> : null}
      </div>
    );
  };

  const effectiveLoadingText = loadingText || authCheckLoadingText;
  const showLoading = effectiveLoadingText !== "";
  const isColdStart = isInitialLoad && !hasCachedData;
  const isAnyAppMutationInFlight = isAddingApp;
  const isAddKeywordsBusy = isAddingKeywords || isAddKeywordsAuthBusy;
  const isRetryFailedBusy = isRetryingFailedKeywords || isRetryFailedAuthBusy;
  const isKeywordAuthBusy =
    isAddKeywordsAuthBusy || isRetryFailedAuthBusy || isForceRefreshAuthBusy;
  const showAddKeywordsOnboardingHighlight = !hasAnyAddedKeyword;
  const showAddAppOnboardingHighlight = !hasAnyAddedNonDefaultApp;
  const showError = !showLoading && errorText !== "";
  const showSuccess = !showLoading && !showError && successText !== "";
  const addButtonLabel = isCompactLayout ? "Add" : "Add Keywords";
  const retryFailedButtonLabel = isRetryingFailedKeywords
    ? "Refreshing failed keywords"
    : `Refresh failed keywords (${failedKeywordCount})`;
  const isRefreshRunning = startupRefreshState?.status === "running";
  const isRefreshStopPending =
    isRefreshRunning &&
    (isStoppingStartupRefresh || startupRefreshState?.stopRequested === true);
  const settingsRefreshStatusLabel = isRestartingStartupRefresh
    ? "Refreshing"
    : isRefreshStopPending
      ? "Stopping refresh"
      : manualRefreshFeedback === "refreshed"
        ? "Refreshed"
        : isRefreshRunning
          ? "Refreshing"
          : "";
  const isStartupRefreshAuthRecoveryAttemptActive =
    isKeywordMutationBlockedByStartupReauth &&
    activeAuthContext === "startup-refresh" &&
    (isStartingAuth ||
      authStatus === "idle" ||
      authStatus === "in_progress");
  const isStartupRefreshResumeInProgress =
    isKeywordMutationBlockedByStartupReauth &&
    (isRestartingStartupRefresh || authStatus === "succeeded");
  const isStartupRefreshAutoRecoveryActive =
    isStartupRefreshAuthRecoveryAttemptActive ||
    isStartupRefreshResumeInProgress;
  const keywordMutationStatusText = isStartupRefreshAuthRecoveryAttemptActive
    ? "Reauthenticating with Apple..."
    : isStartupRefreshResumeInProgress
      ? "Resuming background refresh..."
    : authCheckLoadingText !== ""
      ? "Reauthenticating with Apple..."
      : isKeywordMutationBlockedByStartupReauth
        ? "Apple reauthentication required."
        : "";
  const startupRefreshBanner = useMemo(() => {
    if (keywordMutationStatusText) {
      return {
        tone:
          isKeywordMutationBlockedByStartupReauth &&
          !isStartupRefreshAutoRecoveryActive
            ? ("error" as const)
            : ("muted" as const),
        action: null,
        text: keywordMutationStatusText,
      };
    }
    if (manualRefreshFeedback === "refreshed") {
      return {
        tone: "muted" as const,
        action: null,
        text: "Refreshed.",
      };
    }
    if (!startupRefreshState) return null;
    const { eligibleKeywordCount, refreshedKeywordCount } =
      startupRefreshState.counters;
    const progressLabel =
      eligibleKeywordCount > 0
        ? `${refreshedKeywordCount}/${eligibleKeywordCount} keywords`
        : null;
    if (startupRefreshState.status === "running") {
      return {
        tone: "muted" as const,
        action: null,
        text: progressLabel
          ? `Refreshing local data in background (${progressLabel})...`
          : "Refreshing local data in background...",
      };
    }
    if (startupRefreshState.status !== "failed") return null;
    const progressSuffix = progressLabel ? ` after ${progressLabel}` : "";
    if (startupRefreshState.requiresReauthentication) {
      return {
        tone: "error" as const,
        action: null,
        text: "Apple reauthentication required.",
      };
    }
    return {
      tone: "error" as const,
      action: "retry" as const,
      text: `Background refresh failed${progressSuffix}.`,
    };
  }, [
    isKeywordMutationBlockedByStartupReauth,
    isStartupRefreshAutoRecoveryActive,
    keywordMutationStatusText,
    manualRefreshFeedback,
    startupRefreshState,
  ]);
  const hasRankFiltersApplied =
    showRankingColumns &&
    (minRank !== DEFAULT_MIN_RANK || maxRank !== DEFAULT_MAX_RANK);
  const hasFilters =
    keywordFilter.trim() !== "" ||
    maxDifficulty !== DEFAULT_MAX_DIFFICULTY ||
    minPopularity !== DEFAULT_MIN_POPULARITY ||
    brandFilter !== DEFAULT_BRAND_FILTER ||
    favoriteFilter !== DEFAULT_FAVORITE_FILTER ||
    hasRankFiltersApplied;
  const keywordCountLabelValue = keywordTotalCount;
  const showKeywordPagination = keywordTotalPages > 1;
  const keywordPageLabel = Math.min(keywordPage, keywordTotalPages);
  return (
    <div id="app-shell" className="app-shell">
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
              onClick={openDashboardSettings}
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
                className={showAddAppOnboardingHighlight ? "onboarding-highlight" : ""}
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
                    selectSidebarApp(app.id);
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

      <main className="main">
        <PackageUpdateNotice />
        <Card className="add-card">
          <form id="add-form" className="add-form" onSubmit={onAddKeywords}>
            <div className="onboarding-target-slot add-keywords-slot">
              <Input
                ref={addKeywordsInputRef}
                id="add-keywords"
                type="text"
                className={showAddKeywordsOnboardingHighlight ? "onboarding-highlight" : ""}
                placeholder="Add keywords (comma-separated)"
                value={addInput}
                onChange={(e) => setAddInput(e.target.value)}
              />
            </div>
            <Button
              id="add-submit"
              type="submit"
              disabled={
                isAddKeywordsBusy ||
                (isKeywordAuthBusy && !isAddKeywordsAuthBusy) ||
                isColdStart ||
                isKeywordMutationBlockedByStartupReauth
              }
            >
              <span className={`add-submit-label ${isAddKeywordsBusy ? "is-loading" : ""}`}>{addButtonLabel}</span>
              <span className={`button-loading-spinner ${isAddKeywordsBusy ? "visible" : ""}`} aria-hidden="true" />
            </Button>
            {failedKeywordCount > 0 ? (
              <Button
                id="retry-failed-submit"
                className="retry-failed-button"
                type="button"
                variant="ghost"
                disabled={
                  isRetryFailedBusy ||
                  (isKeywordAuthBusy && !isRetryFailedAuthBusy) ||
                  isColdStart ||
                  isKeywordMutationBlockedByStartupReauth
                }
                onClick={() => {
                  void onRetryFailedKeywords();
                }}
              >
                {retryFailedButtonLabel}
              </Button>
            ) : null}
            <StatusBanners
              showLoading={showLoading}
              loadingText={effectiveLoadingText}
              showError={showError}
              errorText={errorText}
              showSuccess={showSuccess}
              successText={successText}
            />
          </form>
        </Card>

        <Card className="top-toolbar">
          <div
            className={`startup-refresh-status ${startupRefreshBanner ? "visible" : ""} ${
              startupRefreshBanner?.tone === "error" ? "error" : ""
            }`}
          >
            <p
              className="startup-refresh-status-copy"
              title={startupRefreshBanner?.text ?? undefined}
            >
              {startupRefreshBanner?.text}
            </p>
            {startupRefreshBanner?.action === "retry" ? (
              <Button
                id="startup-refresh-retry"
                className="startup-refresh-action"
                variant="outline"
                size="sm"
                type="button"
                disabled={isRestartingStartupRefresh}
                onClick={() => {
                  void restartStartupRefresh({ showCompletionFeedback: true });
                }}
              >
                {isRestartingStartupRefresh ? "Retrying..." : "Retry Refresh"}
              </Button>
            ) : null}
          </div>
          <Button
            id="reset-filters"
            className={hasFilters ? "" : "hidden"}
            variant="outline"
            size="sm"
            type="button"
            onClick={() => {
              setKeywordFilter("");
              setMaxDifficulty(DEFAULT_MAX_DIFFICULTY);
              setMinPopularity(DEFAULT_MIN_POPULARITY);
              setBrandFilter(DEFAULT_BRAND_FILTER);
              setFavoriteFilter(DEFAULT_FAVORITE_FILTER);
              setMinRank(DEFAULT_MIN_RANK);
              setMaxRank(DEFAULT_MAX_RANK);
            }}
          >
            Reset filters
          </Button>

          <Button
            id="clear-selection"
            className={selectedKeywords.size > 1 ? "" : "hidden"}
            variant="outline"
            size="sm"
            type="button"
            onClick={() => {
              setSelectedKeywords(new Set());
              setSelectionAnchor(null);
            }}
          >
            Clear selection ({selectedKeywords.size})
          </Button>

          <Badge id="stats-pill">
            {keywordCountLabelValue} keyword{keywordCountLabelValue === 1 ? "" : "s"}
          </Badge>
          {showKeywordPagination ? (
            <div className="keyword-pagination" aria-label="Keyword pagination">
              <Button
                id="keywords-page-prev"
                variant="outline"
                size="sm"
                type="button"
                disabled={keywordPageLabel <= 1 || showLoading}
                onClick={() => {
                  setKeywordPage((prev) => Math.max(1, prev - 1));
                }}
              >
                Prev
              </Button>
              <span className="keyword-pagination-label">
                Page {keywordPageLabel} of {keywordTotalPages}
              </span>
              <Button
                id="keywords-page-next"
                variant="outline"
                size="sm"
                type="button"
                disabled={keywordPageLabel >= keywordTotalPages || showLoading}
                onClick={() => {
                  setKeywordPage((prev) => Math.min(keywordTotalPages, prev + 1));
                }}
              >
                Next
              </Button>
            </div>
          ) : null}
        </Card>

        <Card className="table-card">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th
                    className={`col-keyword keyword-filter-th ${sortBy === "keyword" ? "active" : ""}`}
                    data-sort-key="keyword"
                    aria-sort={sortBy === "keyword" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                  >
                    <div className="keyword-header">
                      <button
                        type="button"
                        className="column-sort-button"
                        onClick={(event) => {
                          event.stopPropagation();
                          onSortHeader("keyword");
                        }}
                      >
                        {renderSortLabel("keyword")}
                      </button>
                      <Input
                        id="keyword-filter"
                        type="text"
                        placeholder="Search"
                        value={keywordFilter}
                        onChange={(e) => setKeywordFilter(e.target.value)}
                        aria-label="Keyword search"
                      />
                    </div>
                  </th>
                  <th
                    className={`num col-middle sortable ${sortBy === "popularity" ? "active" : ""}`}
                    data-sort-key="popularity"
                    aria-sort={sortBy === "popularity" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    onClick={() => onSortHeader("popularity")}
                  >
                    <div className="column-filter-header">
                      <button
                        type="button"
                        className="column-sort-button"
                        onClick={(event) => {
                          event.stopPropagation();
                          onSortHeader("popularity");
                        }}
                      >
                        {renderSortLabel("popularity")}
                      </button>
                      {renderFilterDropdown("popularity", "Popularity")}
                    </div>
                  </th>
                  <th
                    className={`num col-middle sortable ${sortBy === "difficulty" ? "active" : ""}`}
                    data-sort-key="difficulty"
                    aria-sort={sortBy === "difficulty" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    onClick={() => onSortHeader("difficulty")}
                  >
                    <div className="column-filter-header">
                      <button
                        type="button"
                        className="column-sort-button"
                        onClick={(event) => {
                          event.stopPropagation();
                          onSortHeader("difficulty");
                        }}
                      >
                        {renderSortLabel("difficulty")}
                      </button>
                      {renderFilterDropdown("difficulty", "Difficulty")}
                    </div>
                  </th>
                  {showRankingColumns ? (
                    <>
                      <th
                        className={`num col-middle sortable ${sortBy === "rank" ? "active" : ""}`}
                        data-sort-key="rank"
                        aria-sort={sortBy === "rank" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                        onClick={() => onSortHeader("rank")}
                      >
                        <div className="column-filter-header">
                          <button
                            type="button"
                            className="column-sort-button"
                            onClick={(event) => {
                              event.stopPropagation();
                              onSortHeader("rank");
                            }}
                          >
                            {renderSortLabel("rank")}
                          </button>
                          {renderFilterDropdown("rank", "Rank")}
                        </div>
                      </th>
                      <th
                        className={`col-middle sortable ${sortBy === "change" ? "active" : ""}`}
                        data-sort-key="change"
                        aria-sort={sortBy === "change" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                        onClick={() => onSortHeader("change")}
                      >
                        {renderSortLabel("change")}
                      </th>
                    </>
                  ) : null}
                  <th
                    className={`num col-middle sortable ${sortBy === "appCount" ? "active" : ""}`}
                    data-sort-key="appCount"
                    aria-sort={sortBy === "appCount" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    onClick={() => onSortHeader("appCount")}
                  >
                    {renderSortLabel("appCount")}
                  </th>
                  <th
                    className="col-middle"
                    data-sort-key="brand"
                  >
                    <div className="column-filter-header">
                      <span className="sort-label">
                        <span>Brand</span>
                      </span>
                      {renderFilterDropdown("brand", "Brand")}
                    </div>
                  </th>
                  <th
                    className="col-middle"
                    data-sort-key="favorite"
                  >
                    <div className="column-filter-header">
                      <span className="sort-label">
                        <span>Favorite</span>
                      </span>
                      {renderFilterDropdown("favorite", "Favorite")}
                    </div>
                  </th>
                  <th
                    className={`sortable ${sortBy === "addedAt" ? "active" : ""}`}
                    data-sort-key="addedAt"
                    aria-sort={sortBy === "addedAt" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    onClick={() => onSortHeader("addedAt")}
                  >
                    {renderSortLabel("addedAt")}
                  </th>
                  <th
                    className={`sortable ${sortBy === "updatedAt" ? "active" : ""}`}
                    data-sort-key="updatedAt"
                    aria-sort={sortBy === "updatedAt" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    onClick={() => onSortHeader("updatedAt")}
                  >
                    {renderSortLabel("updatedAt")}
                  </th>
                  <th className="notes-column" data-sort-key="notes">Notes</th>
                </tr>
              </thead>
              <tbody id="keywords-tbody">
                {filteredRows.map((row, index) => {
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
                              void onOpenTopApps(row.keyword);
                            }}
                          >
                            Top Apps
                          </Button>
                        </div>
                      </td>
                      <td className="num col-middle">{row.popularity > 0 ? row.popularity : "-"}</td>
                      <td className="num col-middle">
                        {row.keywordStatus === "failed"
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
                                  void onOpenPositionHistory(row.keyword);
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
                                  void onOpenPositionHistory(row.keyword);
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
                          disabled={favoriteMutationKeywords.has(row.keyword)}
                          onClick={(event) => {
                            event.stopPropagation();
                            void onToggleKeywordFavorite(row.keyword, !row.isFavorite);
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
                              appId: selectedAppId,
                              appName: selectedApp?.name ?? selectedAppId,
                              keyword: row.keyword,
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
          </div>
          {filteredRows.length === 0 ? (
            <p id="empty-state" className="empty">
              {emptyStateText}
            </p>
          ) : null}
        </Card>
      </main>
      {notesEditor ? (
        <KeywordNotesDialog
          target={notesEditor}
          onClose={() => setNotesEditor(null)}
          onSaved={(notes) => {
            if (selectedAppIdRef.current === notesEditor.appId) {
              setKeywords((rows) => rows.map((row) =>
                row.keyword === notesEditor.keyword ? { ...row, notes } : row
              ));
              void loadKeywords(notesEditor.appId, keywordPage).catch((error) => {
                setErrorText(toActionableErrorMessage(error, "Failed to reload keywords after saving notes"));
              });
            }
            setNotesEditor(null);
          }}
        />
      ) : null}
      {keywordActionMenu ? (
        <KeywordActionMenu
          x={keywordActionMenu.x}
          y={keywordActionMenu.y}
          onForceRefresh={() => {
            void onContextAction("force-refresh");
          }}
          onCopy={() => {
            void onContextAction("copy");
          }}
          onDelete={() => {
            void onContextAction("delete");
          }}
        />
      ) : null}
      {appActionMenu ? (
        <AppActionMenu
          x={appActionMenu.x}
          y={appActionMenu.y}
          onDelete={() => {
            onAppContextDelete();
          }}
        />
      ) : null}
      {deleteConfirmMenu ? (
        <ContextDeleteConfirm
          x={deleteConfirmMenu.x}
          y={deleteConfirmMenu.y}
          title={
            deleteConfirmMenu.kind === "app" ? "Delete app?" : "Delete keywords?"
          }
          message={
            deleteConfirmMenu.kind === "app"
              ? `Delete "${deleteConfirmMenu.appName}"?`
              : `Delete ${formatKeywordDeleteLabel(
                  deleteConfirmMenu.keywords
                )} from ${deleteConfirmMenu.appName}?`
          }
          onCancel={() => setDeleteConfirmMenu(null)}
          onConfirm={onConfirmContextDelete}
        />
      ) : null}
      {topAppsKeyword ? (
        <div
          className="dialog-backdrop"
          onClick={() => setTopAppsKeyword(null)}
          role="presentation"
        >
          <section
            className="dialog-card ui-card top-apps-dialog-card"
            role="dialog"
            aria-modal="true"
            aria-label={`Top apps for ${topAppsKeyword}`}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="dialog-header">
              <h2>Top apps for "{topAppsKeyword}"</h2>
              <button
                type="button"
                className="dialog-close"
                aria-label="Close"
                onClick={() => setTopAppsKeyword(null)}
              >
                ×
              </button>
            </header>
            <div className="dialog-content">
              {topAppsLoading ? <p className="dialog-message">Loading top apps...</p> : null}
              {!topAppsLoading && topAppsError ? <p className="dialog-message error">{topAppsError}</p> : null}
              {!topAppsLoading && !topAppsError && topAppsRows.length === 0 ? (
                <p className="dialog-message">No app data found for this keyword.</p>
              ) : null}
              {!topAppsLoading && !topAppsError && topAppsRows.length > 0 ? (
                <div className="top-apps-list" role="list" aria-label={`Top apps for ${topAppsKeyword}`}>
                  {topAppsRows.map((app) => {
                    const iconUrl = getIconUrl(app);
                    const subtitle = app.subtitle?.trim();
                    const appStoreUrl = buildAppStoreUrl(app.appId, DEFAULT_ASO_COUNTRY);
                    const releaseDate = formatCalendarDate(app.releaseDate, displayLocale) || "-";
                    const lastUpdateDate =
                      formatCalendarDate(app.currentVersionReleaseDate, displayLocale) || "-";
                    const ratingValue =
                      typeof app.averageUserRating === "number"
                        ? new Intl.NumberFormat(displayLocale, {
                            minimumFractionDigits: 1,
                            maximumFractionDigits: 1,
                          }).format(app.averageUserRating)
                        : "-";
                    const metricPairs: Array<{
                      label: string;
                      value: string;
                      pairClassName?: string;
                      tooltip?: string;
                    }> = [
                      {
                        label: "RATING",
                        value: ratingValue,
                        pairClassName: "top-app-metric-pair-rating",
                      },
                      {
                        label: "RATINGS",
                        value:
                          typeof app.userRatingCount === "number"
                            ? formatCount(app.userRatingCount, displayLocale)
                            : "-",
                      },
                      {
                        label: "DOWNLOADS",
                        value: app.lastMonthDownloads ?? "N/A",
                        tooltip: "Estimated downloads in the last 30 days",
                      },
                      {
                        label: "REVENUE",
                        value: app.lastMonthRevenue ?? "N/A",
                        tooltip: "Estimated revenue in the last 30 days",
                      },
                      { label: "FIRST RELEASE", value: releaseDate },
                      { label: "LAST UPDATE", value: lastUpdateDate },
                    ];
                    return (
                      <article className="top-app-row" key={`${topAppsKeyword}-${app.rank}-${app.appId}`} role="listitem">
                        <span className="top-app-order">{app.rank}</span>
                        <div className="top-app-card">
                          <div className="top-app-main">
                            <div className="top-app-media">
                              {iconUrl ? (
                                <img src={iconUrl} alt="" loading="lazy" className="top-app-icon" />
                              ) : (
                                <span className="top-app-icon-fallback">
                                  {(app.name?.trim().charAt(0) || "?").toUpperCase()}
                                </span>
                              )}
                            </div>
                            <div className="top-app-content">
                              <h3 className="top-app-name">{app.name ?? app.appId}</h3>
                              <p className={subtitle ? "top-app-subtitle" : "top-app-subtitle muted"}>
                                {subtitle || "No subtitle available"}
                              </p>
                            </div>
                            <div className="top-app-side">
                              <div className="top-app-metrics-inline" role="group" aria-label="App metrics">
                                {metricPairs.map((metric) => (
                                  <div className="top-app-metric-entry" key={metric.label}>
                                    <div
                                      className={`top-app-metric-pair${metric.pairClassName ? ` ${metric.pairClassName}` : ""}`}
                                    >
                                      <span className="top-app-metric-label" title={metric.tooltip}>
                                        {metric.label}
                                      </span>
                                      <span className="top-app-metric-value" title={metric.tooltip}>
                                        {metric.value}
                                      </span>
                                    </div>
                                  </div>
                                ))}
                              </div>
                              <div className="top-app-actions">
                                <a
                                  href={appStoreUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="ui-btn ui-btn--outline ui-btn--sm top-app-store-button"
                                  aria-label="Open in App Store"
                                  title="Open in App Store"
                                >
                                  <OpenInNewTabIcon />
                                </a>
                              </div>
                            </div>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </section>
        </div>
      ) : null}
      {positionHistoryKeyword ? (
        <div
          className="dialog-backdrop"
          onClick={() => {
            setPositionHistoryHoverPoint(null);
            setPositionHistoryKeyword(null);
          }}
          role="presentation"
        >
          <section
            className="dialog-card ui-card position-history-dialog-card"
            role="dialog"
            aria-modal="true"
            aria-label={`Position history for ${positionHistoryKeyword}`}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="dialog-header">
              <h2>Position history for "{positionHistoryKeyword}"</h2>
              <button
                type="button"
                className="dialog-close"
                aria-label="Close"
                onClick={() => {
                  setPositionHistoryHoverPoint(null);
                  setPositionHistoryKeyword(null);
                }}
              >
                ×
              </button>
            </header>
            <div className="dialog-content">
              {positionHistoryLoading ? (
                <p className="dialog-message">Loading history...</p>
              ) : null}
              {!positionHistoryLoading && positionHistoryError ? (
                <p className="dialog-message error">{positionHistoryError}</p>
              ) : null}
              {!positionHistoryLoading &&
              !positionHistoryError &&
              positionHistoryChart == null ? (
                <p className="dialog-message">No position history yet.</p>
              ) : null}
              {!positionHistoryLoading &&
              !positionHistoryError &&
              positionHistoryChart != null ? (
                <div className="position-history-chart-wrap">
                  <div className="position-history-meta">
                    <span>
                      Best rank: <strong>{positionHistoryChart.bestPosition}</strong>
                    </span>
                    <span>
                      Worst rank: <strong>{positionHistoryChart.worstPosition}</strong>
                    </span>
                  </div>
                  <svg
                    className="position-history-chart"
                    viewBox={`0 0 ${positionHistoryChart.chartWidth} ${positionHistoryChart.chartHeight}`}
                    role="img"
                    aria-label={`Position trend for ${positionHistoryKeyword}`}
                  >
                    {positionHistoryChart.yTicks.map((tick) => (
                      <g key={`y-${tick.rank}`}>
                        <line
                          x1={POSITION_HISTORY_CHART_PADDING.left}
                          y1={tick.y}
                          x2={
                            positionHistoryChart.chartWidth -
                            POSITION_HISTORY_CHART_PADDING.right
                          }
                          y2={tick.y}
                          className="position-history-guide-line"
                        />
                        <text
                          x={positionHistoryChart.chartWidth - POSITION_HISTORY_CHART_PADDING.right + 6}
                          y={tick.y}
                          className="position-history-tick-label"
                          textAnchor="start"
                          dominantBaseline="middle"
                        >
                          {tick.rank}
                        </text>
                      </g>
                    ))}
                    {positionHistoryChart.monthTicks.map((tick, index) => (
                      <g key={`x-${tick.label}-${index}`}>
                        <line
                          x1={tick.x}
                          y1={POSITION_HISTORY_CHART_PADDING.top}
                          x2={tick.x}
                          y2={
                            positionHistoryChart.chartHeight -
                            POSITION_HISTORY_CHART_PADDING.bottom
                          }
                          className="position-history-guide-line position-history-guide-line-vertical"
                        />
                        <text
                          x={tick.x}
                          y={positionHistoryChart.chartHeight - POSITION_HISTORY_CHART_PADDING.bottom + 18}
                          className="position-history-tick-label"
                          textAnchor="middle"
                        >
                          {tick.label}
                        </text>
                      </g>
                    ))}
                    <line
                      x1={POSITION_HISTORY_CHART_PADDING.left}
                      y1={
                        positionHistoryChart.chartHeight -
                        POSITION_HISTORY_CHART_PADDING.bottom
                      }
                      x2={
                        positionHistoryChart.chartWidth -
                        POSITION_HISTORY_CHART_PADDING.right
                      }
                      y2={
                        positionHistoryChart.chartHeight -
                        POSITION_HISTORY_CHART_PADDING.bottom
                      }
                      className="position-history-axis"
                    />
                    <path
                      d={positionHistoryChart.linePath}
                      className="position-history-line"
                    />
                    {positionHistoryChart.points.map((point) => (
                      <circle
                        key={`${point.capturedAt}-${point.position}`}
                        cx={point.x}
                        cy={point.y}
                        r={4}
                        className="position-history-point"
                        tabIndex={0}
                        onMouseEnter={() => setPositionHistoryHoverPoint(point)}
                        onMouseLeave={() => setPositionHistoryHoverPoint(null)}
                        onFocus={() => setPositionHistoryHoverPoint(point)}
                        onBlur={() => setPositionHistoryHoverPoint(null)}
                      >
                        <title>
                          {`${formatCalendarDate(point.capturedAt, displayLocale) ?? point.capturedAt} • Rank ${point.position}`}
                        </title>
                      </circle>
                    ))}
                    {positionHistoryTooltip ? (
                      <g className="position-history-tooltip" pointerEvents="none">
                        <rect
                          x={positionHistoryTooltip.x}
                          y={positionHistoryTooltip.y}
                          width={positionHistoryTooltip.width}
                          height={positionHistoryTooltip.height}
                          rx={8}
                          ry={8}
                          className="position-history-tooltip-bg"
                        />
                        <text
                          x={positionHistoryTooltip.x + 8}
                          y={positionHistoryTooltip.y + 16}
                          className="position-history-tooltip-line"
                        >
                          {positionHistoryTooltip.dateLabel}
                        </text>
                        <text
                          x={positionHistoryTooltip.x + 8}
                          y={positionHistoryTooltip.y + 32}
                          className="position-history-tooltip-line position-history-tooltip-line-rank"
                        >
                          {positionHistoryTooltip.rankLabel}
                        </text>
                      </g>
                    ) : null}
                  </svg>
                </div>
              ) : null}
            </div>
          </section>
        </div>
      ) : null}
      {isSettingsOpen ? (
        <div
          className="dialog-backdrop settings-dialog-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsSettingsOpen(false);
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
                onClick={() => setIsSettingsOpen(false)}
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
                {settingsRefreshStatusLabel ? (
                  <span
                    id="settings-refresh-status"
                    className="settings-refresh-status"
                    role="status"
                  >
                    {settingsRefreshStatusLabel}
                  </span>
                ) : null}
                {isRefreshRunning &&
                !isRestartingStartupRefresh &&
                !isRefreshStopPending ? (
                  <Button
                    id="settings-refresh-action"
                    type="button"
                    variant="outline"
                    disabled={isKeywordMutationBlockedByStartupReauth}
                    onClick={() => {
                      void stopStartupRefresh();
                    }}
                  >
                    Stop Refresh
                  </Button>
                ) : !settingsRefreshStatusLabel ? (
                  <Button
                    id="settings-refresh-action"
                    type="button"
                    variant="primary"
                    disabled={isKeywordMutationBlockedByStartupReauth}
                    onClick={() => {
                      void restartStartupRefresh({ showCompletionFeedback: true });
                    }}
                  >
                    Refresh Now
                  </Button>
                ) : null}
              </div>
            </div>
          </section>
        </div>
      ) : null}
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
        isBusy={isAnyAppMutationInFlight}
        isColdStart={isColdStart}
        isOwnedAppId={(appId) => existingOwnedAppIds.has(appId)}
      />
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
    </div>
  );
}
