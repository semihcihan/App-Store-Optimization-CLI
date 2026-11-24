import { useEffect, useState } from "react";
import {
  DASHBOARD_FILTER_BOUNDS,
  DASHBOARD_FILTER_DEFAULTS,
  type DashboardBrandFilter,
  type DashboardFavoriteFilter,
} from "../filter-constants";

export type SortKey =
  | "keyword"
  | "popularity"
  | "difficulty"
  | "appCount"
  | "rank"
  | "change"
  | "addedAt"
  | "updatedAt";
export type SortDir = "asc" | "desc";

const SORT_STORAGE_KEY = "aso-dashboard:keyword-sort";
const FILTERS_STORAGE_KEY = "aso-dashboard:keyword-filters";
const KEYWORD_SEARCH_DEBOUNCE_MS = 300;
const DEFAULT_SORT_STATE: { key: SortKey; dir: SortDir } = {
  key: "updatedAt",
  dir: "desc",
};
const DEFAULT_FILTER_STATE = DASHBOARD_FILTER_DEFAULTS;

function isSortKey(value: unknown): value is SortKey {
  return (
    value === "keyword" ||
    value === "popularity" ||
    value === "difficulty" ||
    value === "appCount" ||
    value === "rank" ||
    value === "change" ||
    value === "addedAt" ||
    value === "updatedAt"
  );
}

function isSortDir(value: unknown): value is SortDir {
  return value === "asc" || value === "desc";
}

function isBrandFilter(value: unknown): value is DashboardBrandFilter {
  return value === "all" || value === "brand" || value === "non_brand";
}

function isFavoriteFilter(value: unknown): value is DashboardFavoriteFilter {
  return value === "all" || value === "favorite" || value === "non_favorite";
}

function getStoredSortState(): { key: SortKey; dir: SortDir } {
  if (typeof window === "undefined") return DEFAULT_SORT_STATE;
  try {
    const raw = localStorage.getItem(SORT_STORAGE_KEY);
    if (!raw) return DEFAULT_SORT_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_SORT_STATE;
    const maybeKey = (parsed as { key?: unknown }).key;
    const maybeDir = (parsed as { dir?: unknown }).dir;
    if (!isSortKey(maybeKey) || !isSortDir(maybeDir)) return DEFAULT_SORT_STATE;
    return { key: maybeKey, dir: maybeDir };
  } catch {
    return DEFAULT_SORT_STATE;
  }
}

function coerceIntegerInRange(
  value: unknown,
  minInclusive: number,
  maxInclusive: number
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value)) return null;
  if (value < minInclusive || value > maxInclusive) return null;
  return value;
}

function getStoredFilterState(): typeof DEFAULT_FILTER_STATE {
  if (typeof window === "undefined") return DEFAULT_FILTER_STATE;
  try {
    const raw = localStorage.getItem(FILTERS_STORAGE_KEY);
    if (!raw) return DEFAULT_FILTER_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_FILTER_STATE;

    const minPopularity = coerceIntegerInRange(
      (parsed as { minPopularity?: unknown }).minPopularity,
      DASHBOARD_FILTER_BOUNDS.minPopularity.min,
      DASHBOARD_FILTER_BOUNDS.minPopularity.max
    );
    const maxDifficulty = coerceIntegerInRange(
      (parsed as { maxDifficulty?: unknown }).maxDifficulty,
      DASHBOARD_FILTER_BOUNDS.maxDifficulty.min,
      DASHBOARD_FILTER_BOUNDS.maxDifficulty.max
    );
    const minRank = coerceIntegerInRange(
      (parsed as { minRank?: unknown }).minRank,
      DASHBOARD_FILTER_BOUNDS.minRank.min,
      DASHBOARD_FILTER_BOUNDS.minRank.max
    );
    const maxRank = coerceIntegerInRange(
      (parsed as { maxRank?: unknown }).maxRank,
      DASHBOARD_FILTER_BOUNDS.maxRank.min,
      DASHBOARD_FILTER_BOUNDS.maxRank.max
    );
    const parsedBrand = (parsed as { brand?: unknown }).brand;
    const brand = isBrandFilter(parsedBrand)
      ? parsedBrand
      : DEFAULT_FILTER_STATE.brand;
    const parsedFavorite = (parsed as { favorite?: unknown }).favorite;
    const favorite = isFavoriteFilter(parsedFavorite)
      ? parsedFavorite
      : DEFAULT_FILTER_STATE.favorite;

    if (
      minPopularity == null ||
      maxDifficulty == null ||
      minRank == null ||
      maxRank == null
    ) {
      return DEFAULT_FILTER_STATE;
    }
    if (minRank > maxRank) return DEFAULT_FILTER_STATE;

    return {
      minPopularity,
      maxDifficulty,
      customMinPopularity: coerceIntegerInRange(
        (parsed as { customMinPopularity?: unknown }).customMinPopularity,
        DASHBOARD_FILTER_BOUNDS.minPopularity.min,
        DASHBOARD_FILTER_BOUNDS.minPopularity.max
      ),
      customMaxDifficulty: coerceIntegerInRange(
        (parsed as { customMaxDifficulty?: unknown }).customMaxDifficulty,
        DASHBOARD_FILTER_BOUNDS.maxDifficulty.min,
        DASHBOARD_FILTER_BOUNDS.maxDifficulty.max
      ),
      brand,
      favorite,
      minRank,
      maxRank,
    };
  } catch {
    return DEFAULT_FILTER_STATE;
  }
}

export function useFiltersSort({ showRankingColumns }: { showRankingColumns: boolean }) {
  const [initialFilterState] = useState(() => getStoredFilterState());
  const [keywordFilter, setKeywordFilter] = useState("");
  const [keywordSearch, setKeywordSearch] = useState("");
  const [maxDifficulty, setMaxDifficulty] = useState(initialFilterState.maxDifficulty);
  const [minPopularity, setMinPopularity] = useState(initialFilterState.minPopularity);
  const [customMinPopularity, setCustomMinPopularity] = useState(
    initialFilterState.customMinPopularity
  );
  const [customMaxDifficulty, setCustomMaxDifficulty] = useState(
    initialFilterState.customMaxDifficulty
  );
  const [brandFilter, setBrandFilter] = useState(initialFilterState.brand);
  const [favoriteFilter, setFavoriteFilter] = useState(initialFilterState.favorite);
  const [minRank, setMinRank] = useState(initialFilterState.minRank);
  const [maxRank, setMaxRank] = useState(initialFilterState.maxRank);
  const [sortBy, setSortBy] = useState<SortKey>(() => getStoredSortState().key);
  const [sortDir, setSortDir] = useState<SortDir>(() => getStoredSortState().dir);

  useEffect(() => {
    const normalized = keywordFilter.trim().toLowerCase();
    if (normalized === keywordSearch) return;
    const timer = window.setTimeout(
      () => setKeywordSearch(normalized),
      KEYWORD_SEARCH_DEBOUNCE_MS
    );
    return () => window.clearTimeout(timer);
  }, [keywordFilter, keywordSearch]);

  const clearKeywordFilter = () => {
    setKeywordFilter("");
    setKeywordSearch("");
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify({ key: sortBy, dir: sortDir }));
    } catch {
      // no-op
    }
  }, [sortBy, sortDir]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      localStorage.setItem(
        FILTERS_STORAGE_KEY,
        JSON.stringify({
          maxDifficulty,
          minPopularity,
          customMinPopularity,
          customMaxDifficulty,
          brand: brandFilter,
          favorite: favoriteFilter,
          minRank,
          maxRank,
        })
      );
    } catch {
      // no-op
    }
  }, [
    maxDifficulty,
    minPopularity,
    customMinPopularity,
    customMaxDifficulty,
    brandFilter,
    favoriteFilter,
    minRank,
    maxRank,
  ]);

  useEffect(() => {
    if (showRankingColumns) return;
    if (sortBy !== "rank" && sortBy !== "change") return;
    setSortBy(DEFAULT_SORT_STATE.key);
    setSortDir(DEFAULT_SORT_STATE.dir);
  }, [showRankingColumns, sortBy]);


  return {
    keywordFilter,
    setKeywordFilter,
    keywordSearch,
    clearKeywordFilter,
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
  };
}
