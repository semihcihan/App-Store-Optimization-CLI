import { useCallback, useMemo, useRef, useState } from "react";
import { apiWrite, DEFAULT_ASO_COUNTRY, type KeywordMutationSelection } from "../app-helpers";
import { DASHBOARD_FILTER_DEFAULTS } from "../filter-constants";
import { useFiltersSort, type SortDir, type SortKey } from "./use-filters-sort";
import { keywordRecordKey, useKeywordPage, type KeywordScope } from "./use-keyword-page";
import { useSelection } from "./use-selection";

const KEYWORDS_PAGE_SIZE = 100;
const DEFAULT_SORT_DIRECTION: Record<SortKey, SortDir> = {
  keyword: "asc",
  popularity: "desc",
  difficulty: "desc",
  appCount: "desc",
  rank: "asc",
  change: "asc",
  addedAt: "desc",
  updatedAt: "desc",
};

export type KeywordRowTarget = KeywordScope & { keyword: string; associationId?: string };
export type KeywordSelectionTarget = KeywordScope & KeywordMutationSelection;

type KeywordTableOptions = {
  appId: string;
  instanceId?: string;
  showRankingColumns: boolean;
  enabled: boolean;
};

export function useKeywordTable({ appId, instanceId, showRankingColumns, enabled }: KeywordTableOptions) {
  const filters = useFiltersSort({ showRankingColumns });
  const {
    keywordSearch, sortBy, sortDir, minPopularity, maxDifficulty, brandFilter, favoriteFilter,
  } = filters;
  const minRank = showRankingColumns ? filters.minRank : DASHBOARD_FILTER_DEFAULTS.minRank;
  const maxRank = showRankingColumns ? filters.maxRank : DASHBOARD_FILTER_DEFAULTS.maxRank;
  const scope = useMemo(() => ({ appId, instanceId, country: DEFAULT_ASO_COUNTRY }), [appId, instanceId]);
  const query = useMemo(() => {
    const params = new URLSearchParams({
      country: scope.country,
      appId: scope.appId,
      view: "table",
      pageSize: String(KEYWORDS_PAGE_SIZE),
      sortBy,
      sortDir,
      minPopularity: String(minPopularity),
      maxDifficulty: String(maxDifficulty),
      brand: brandFilter,
      favorite: favoriteFilter,
      minRank: String(minRank),
      maxRank: String(maxRank),
    });
    if (keywordSearch) params.set("keyword", keywordSearch);
    if (scope.instanceId) params.set("instanceId", scope.instanceId);
    return { ...scope, key: params.toString() };
  }, [scope, sortBy, sortDir, minPopularity, maxDifficulty, brandFilter, favoriteFilter, minRank, maxRank, keywordSearch]);

  const page = useKeywordPage(query, enabled);
  const { rows, refresh } = page;
  const selection = useSelection({ keywords: rows, viewKey: page.viewKey });
  const pendingFavorites = useRef(new Set<string>());
  const [favoriteSaves, setFavoriteSaves] = useState<ReadonlySet<string>>(() => new Set());

  const captureSelection = useCallback((selected: string[]): KeywordSelectionTarget => {
    const names = new Set(selected);
    const targets = rows.filter((row) => names.has(row.keyword));
    const entries = targets.flatMap(({ normalizedKeyword, associationId }) =>
      associationId ? [[normalizedKeyword, associationId] as const] : []
    );
    return {
      ...scope,
      keywords: targets.map((row) => row.normalizedKeyword),
      associationIds: entries.length ? Object.fromEntries(entries) : undefined,
    };
  }, [rows, scope]);

  const saveFavorite = async (target: KeywordRowTarget, isFavorite: boolean) => {
    const { keyword, associationId } = target;
    const key = keywordRecordKey(target, keyword, associationId);
    if (pendingFavorites.current.has(key)) return;
    pendingFavorites.current.add(key);
    setFavoriteSaves(new Set(pendingFavorites.current));
    try {
      await apiWrite("POST", "/api/aso/keywords/favorite", { ...target, isFavorite });
      await refresh(target, { keyword, associationId, changes: { isFavorite } });
    } finally {
      pendingFavorites.current.delete(key);
      setFavoriteSaves(new Set(pendingFavorites.current));
    }
  };

  const saveNotes = async (target: KeywordRowTarget, notes: string) => {
    await apiWrite("PATCH", "/api/aso/keywords/notes", { ...target, notes });
    void refresh(target, { keyword: target.keyword, associationId: target.associationId, changes: { notes } });
  };

  const deleteKeywords = useCallback(async (target: KeywordSelectionTarget) => {
    const result = await apiWrite<{ removedCount: number; skippedCount?: number }>(
      "DELETE", "/api/aso/keywords", target
    );
    await refresh(target);
    return result;
  }, [refresh]);

  const sort = (key: SortKey) => {
    if (sortBy === key) {
      filters.setSortDir((current) => current === "asc" ? "desc" : "asc");
    } else {
      filters.setSortBy(key);
      filters.setSortDir(DEFAULT_SORT_DIRECTION[key]);
    }
  };

  const setRankMin = (value: number) => {
    filters.setMinRank(value);
    if (value > filters.maxRank) filters.setMaxRank(value);
  };

  const setRankMax = (value: number) => {
    filters.setMaxRank(value);
    if (value < filters.minRank) filters.setMinRank(value);
  };

  const resetFilters = () => {
    const defaults = DASHBOARD_FILTER_DEFAULTS;
    filters.clearKeywordFilter();
    filters.setMinPopularity(defaults.minPopularity);
    filters.setMaxDifficulty(defaults.maxDifficulty);
    filters.setBrandFilter(defaults.brand);
    filters.setFavoriteFilter(defaults.favorite);
    filters.setMinRank(defaults.minRank);
    filters.setMaxRank(defaults.maxRank);
  };

  const defaults = DASHBOARD_FILTER_DEFAULTS;
  const hasFilters = filters.keywordFilter.trim() !== "" || keywordSearch !== ""
    || maxDifficulty !== defaults.maxDifficulty || minPopularity !== defaults.minPopularity
    || brandFilter !== defaults.brand || favoriteFilter !== defaults.favorite
    || minRank !== defaults.minRank || maxRank !== defaults.maxRank;

  return {
    ...page, ...selection, scope, filters, sort, setRankMin, setRankMax, hasFilters, resetFilters,
    captureSelection, favoriteSaves, saveFavorite, saveNotes, deleteKeywords,
  };
}
