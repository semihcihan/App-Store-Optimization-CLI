import { useCallback, useMemo, useRef, useState } from "react";
import { Input } from "../ui-react";
import type { SortKey } from "../hooks/use-filters-sort";
import type { useKeywordTable } from "../hooks/use-keyword-table";
import { useMenuDismissal } from "../hooks/use-menu-dismissal";
import { NumericFilterMenu, type NumericFilterMenuHandle } from "./numeric-filter-menu";
import {
  DASHBOARD_FILTER_BOUNDS, DASHBOARD_FILTER_DEFAULTS, DASHBOARD_FILTER_OPTIONS, DASHBOARD_RANK_OPEN_ENDED_LABEL,
} from "../filter-constants";

type FilterMenuKey = "popularity" | "difficulty" | "brand" | "favorite" | "rank";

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

type KeywordTableHeaderProps = {
  filters: ReturnType<typeof useKeywordTable>["filters"];
  showRankingColumns: boolean;
  onSort: (key: SortKey) => void;
  setRankMin: (value: number) => void;
  setRankMax: (value: number) => void;
};

export function KeywordTableHeader({
  filters, showRankingColumns, onSort: onSortHeader, setRankMin: setRankMinValue, setRankMax: setRankMaxValue,
}: KeywordTableHeaderProps) {
  const {
    keywordFilter, setKeywordFilter, maxDifficulty, setMaxDifficulty, minPopularity, setMinPopularity,
    customMinPopularity, setCustomMinPopularity, customMaxDifficulty, setCustomMaxDifficulty,
    brandFilter, setBrandFilter, favoriteFilter, setFavoriteFilter, minRank, maxRank, sortBy, sortDir,
  } = filters;
  const [openFilterMenu, setOpenFilterMenu] = useState<FilterMenuKey | null>(null);
  const numericFilterMenuRef = useRef<NumericFilterMenuHandle>(null);
  const closeFilterMenu = useCallback(() => setOpenFilterMenu(null), []);
  const applyNumericDraft = useCallback(() => numericFilterMenuRef.current?.applyEdit() ?? true, []);
  useMenuDismissal({
    selector: ".filter-dropdown",
    enabled: openFilterMenu !== null,
    onDismiss: closeFilterMenu,
    applyOutsideEdit: applyNumericDraft,
  });

  const renderSortLabel = (key: SortKey) => {
    const isActive = sortBy === key;
    return (
      <span className={`sort-label ${isActive ? "active" : ""}`}>
        <span>{SORT_LABEL_BY_KEY[key]}</span>
      </span>
    );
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
          onClose={closeFilterMenu}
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
          onClose={closeFilterMenu}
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
            if (!applyNumericDraft()) return;
            setOpenFilterMenu((prev) => (prev === key ? null : key));
          }}
        >
          {applied ? <span className="filter-trigger-value">{applied}</span> : <FilterIcon />}
        </button>
        {isOpen ? <div className="filter-dropdown-menu">{renderFilterMenu(key)}</div> : null}
      </div>
    );
  };

  return (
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

  );
}
