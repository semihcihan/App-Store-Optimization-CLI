import type Database from "better-sqlite3";

const DEFAULT_KEYWORDS_PAGE = 1;
const DEFAULT_KEYWORDS_PAGE_SIZE = 100;
const MAX_KEYWORDS_PAGE_SIZE = 500;
const DEFAULT_MIN_POPULARITY = 0;
const DEFAULT_MAX_DIFFICULTY = 100;
const DEFAULT_MIN_RANK = 0;
const DEFAULT_MAX_RANK = 201;
const MAX_CACHED_COUNTS = 128;

type KeywordSortKey =
  | "keyword"
  | "popularity"
  | "difficulty"
  | "appCount"
  | "rank"
  | "change"
  | "addedAt"
  | "updatedAt";
type KeywordSortDir = "asc" | "desc";
type KeywordBrandFilter = "all" | "brand" | "non_brand";
type KeywordFavoriteFilter = "all" | "favorite" | "non_favorite";

type KeywordPagedQuery = {
  page: number;
  pageSize: number;
  keywordFilter: string;
  minPopularity: number;
  maxDifficulty: number;
  brandFilter: KeywordBrandFilter;
  favoriteFilter: KeywordFavoriteFilter;
  minRank: number;
  maxRank: number;
  sortBy: KeywordSortKey;
  sortDir: KeywordSortDir;
};

type KeywordPagedRow = {
  normalized_keyword: string;
  keyword: string;
  popularity: number | null;
  difficulty_score: number | null;
  min_difficulty_score: number | null;
  is_brand_keyword: number | null;
  app_count: number | null;
  keyword_match: string | null;
  ordered_app_ids: string;
  created_at: string;
  added_at: string | null;
  updated_at: string;
  order_expires_at: string;
  popularity_expires_at: string;
  is_favorite: number;
  notes: string;
  association_id: string;
  current_position: number | null;
  previous_position: number | null;
  failure_stage: string | null;
  failure_reason_code: string | null;
  failure_message: string | null;
  failure_status_code: number | null;
  failure_retryable: number | null;
  failure_attempts: number | null;
  failure_request_id: string | null;
  failure_updated_at: string | null;
};

type KeywordPagedSummaryRow = {
  total_count: number;
  failed_count: number;
  pending_count: number;
};

type AppAssociationRow = {
  app_id: string;
  keyword: string;
  previous_position: number | null;
};

function toBoundedInteger(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value == null || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

function parseKeywordSortKey(value: string | undefined): KeywordSortKey {
  switch (value) {
    case "keyword":
    case "popularity":
    case "difficulty":
    case "appCount":
    case "rank":
    case "change":
    case "addedAt":
    case "updatedAt":
      return value;
    default:
      return "updatedAt";
  }
}

function parseKeywordSortDir(value: string | undefined): KeywordSortDir {
  return value === "asc" || value === "desc" ? value : "desc";
}

function parseKeywordBrandFilter(
  value: string | undefined
): KeywordBrandFilter {
  if (value === "brand" || value === "non_brand") return value;
  return "all";
}

function parseKeywordFavoriteFilter(
  value: string | undefined
): KeywordFavoriteFilter {
  if (value === "favorite" || value === "non_favorite") return value;
  return "all";
}

function parseOrderedAppIds(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((value) => String(value));
  } catch {
    return [];
  }
}

function parseKeywordPagedQuery(
  query: Record<string, string>
): KeywordPagedQuery {
  const minRank = toBoundedInteger(
    query.minRank,
    DEFAULT_MIN_RANK,
    DEFAULT_MIN_RANK,
    DEFAULT_MAX_RANK
  );
  const maxRank = toBoundedInteger(
    query.maxRank,
    DEFAULT_MAX_RANK,
    DEFAULT_MIN_RANK,
    DEFAULT_MAX_RANK
  );
  const normalizedMinRank = Math.min(minRank, maxRank);
  const normalizedMaxRank = Math.max(minRank, maxRank);
  return {
    page: toBoundedInteger(
      query.page,
      DEFAULT_KEYWORDS_PAGE,
      DEFAULT_KEYWORDS_PAGE,
      Number.MAX_SAFE_INTEGER
    ),
    pageSize: toBoundedInteger(
      query.pageSize,
      DEFAULT_KEYWORDS_PAGE_SIZE,
      1,
      MAX_KEYWORDS_PAGE_SIZE
    ),
    keywordFilter: (query.keyword ?? "").trim(),
    minPopularity: toBoundedInteger(
      query.minPopularity,
      DEFAULT_MIN_POPULARITY,
      DEFAULT_MIN_POPULARITY,
      100
    ),
    maxDifficulty: toBoundedInteger(
      query.maxDifficulty,
      DEFAULT_MAX_DIFFICULTY,
      0,
      DEFAULT_MAX_DIFFICULTY
    ),
    brandFilter: parseKeywordBrandFilter(query.brand),
    favoriteFilter: parseKeywordFavoriteFilter(query.favorite),
    minRank: normalizedMinRank,
    maxRank: normalizedMaxRank,
    sortBy: parseKeywordSortKey(query.sortBy),
    sortDir: parseKeywordSortDir(query.sortDir),
  };
}

function buildPagedKeywordWhereClause(parsed: KeywordPagedQuery): {
  clause: string;
  args: unknown[];
} {
  const clauses: string[] = [];
  const args: unknown[] = [];

  if (parsed.keywordFilter !== "") {
    clauses.push("LOWER(keyword) LIKE ?");
    args.push(`%${parsed.keywordFilter.toLowerCase()}%`);
  }
  if (parsed.minPopularity > DEFAULT_MIN_POPULARITY) {
    clauses.push("COALESCE(popularity, 0) > ?");
    args.push(parsed.minPopularity);
  }
  if (parsed.maxDifficulty < DEFAULT_MAX_DIFFICULTY) {
    clauses.push("(difficulty_score IS NULL OR difficulty_score < ?)");
    args.push(parsed.maxDifficulty);
  }
  if (parsed.brandFilter === "brand") {
    clauses.push("is_brand_keyword = 1");
  } else if (parsed.brandFilter === "non_brand") {
    clauses.push("is_brand_keyword = 0");
  }
  if (parsed.favoriteFilter === "favorite") {
    clauses.push("is_favorite = 1");
  } else if (parsed.favoriteFilter === "non_favorite") {
    clauses.push("is_favorite = 0");
  }
  const hasRankLowerBound = parsed.minRank > DEFAULT_MIN_RANK;
  const hasRankUpperBound = parsed.maxRank < DEFAULT_MAX_RANK;
  if (hasRankLowerBound || hasRankUpperBound) {
    clauses.push("current_position IS NOT NULL");
    if (hasRankLowerBound) {
      clauses.push("current_position > ?");
      args.push(parsed.minRank);
    }
    if (hasRankUpperBound) {
      clauses.push("current_position < ?");
      args.push(parsed.maxRank);
    }
  }

  return {
    clause: clauses.length > 0 ? clauses.join(" AND ") : "1=1",
    args,
  };
}

function buildPagedKeywordOrderClause(
  sortBy: KeywordSortKey,
  sortDir: KeywordSortDir
): string {
  const dir = sortDir === "asc" ? "ASC" : "DESC";
  switch (sortBy) {
    case "keyword":
      return `keyword COLLATE NOCASE ${dir}, normalized_keyword COLLATE NOCASE ASC, normalized_keyword`;
    case "popularity":
      return `popularity IS NULL ASC, popularity ${dir}, keyword COLLATE NOCASE ASC, normalized_keyword`;
    case "difficulty":
      return `difficulty_score IS NULL ASC, difficulty_score ${dir}, keyword COLLATE NOCASE ASC, normalized_keyword`;
    case "appCount":
      return `app_count IS NULL ASC, app_count ${dir}, keyword COLLATE NOCASE ASC, normalized_keyword`;
    case "rank":
      return `current_position IS NULL ASC, current_position ${dir}, keyword COLLATE NOCASE ASC, normalized_keyword`;
    case "change":
      return `position_change IS NULL ASC, position_change ${dir}, keyword COLLATE NOCASE ASC, normalized_keyword`;
    case "addedAt":
      return `added_at IS NULL ASC, added_at ${dir}, keyword COLLATE NOCASE ASC, normalized_keyword`;
    case "updatedAt":
    default:
      return `updated_at IS NULL ASC, updated_at ${dir}, keyword COLLATE NOCASE ASC, normalized_keyword`;
  }
}

type PageCountCache = {
  version: number;
  summary: Map<string, KeywordPagedSummaryRow>;
  filtered: Map<string, number>;
};

const countCaches = new WeakMap<Database.Database, PageCountCache>();

function cacheForSnapshot(db: Database.Database): PageCountCache | undefined {
  if (!db.readonly) return;
  // This pragma is the first statement in the transaction, so the version and
  // the page SELECTs refer to the same snapshot even if another connection writes.
  const version = db.pragma("data_version", { simple: true }) as number;
  const cached = countCaches.get(db);
  if (cached?.version === version) return cached;
  const cache = { version, summary: new Map(), filtered: new Map() };
  countCaches.set(db, cache);
  return cache;
}

function cacheCount<T>(
  cache: Map<string, T> | undefined,
  key: string,
  read: () => T
): T {
  const cached = cache?.get(key);
  if (cached !== undefined) return cached;
  const value = read();
  if (cache) {
    if (cache.size >= MAX_CACHED_COUNTS) cache.clear();
    cache.set(key, value);
  }
  return value;
}

const keywordJoins = (indexed: boolean) => `
  FROM app_keywords AS ak
  LEFT JOIN aso_keywords AS k ${indexed ? "INDEXED BY idx_aso_keywords_dashboard_page" : ""}
    ON k.country = ak.country AND k.normalized_keyword = ak.keyword
  LEFT JOIN aso_keyword_failures AS f
    ON f.country = ak.country AND f.normalized_keyword = ak.keyword
  WHERE ak.country = ? AND ak.app_id = ?
`;

const scopedSql = `
  WITH scoped AS (
    SELECT ak.keyword AS normalized_keyword,
           COALESCE(k.keyword, ak.keyword) AS keyword,
           k.popularity, k.difficulty_score, k.app_count, k.is_brand_keyword,
           COALESCE(ak.is_favorite, 0) AS is_favorite,
           ak.added_at,
           COALESCE(k.updated_at, f.updated_at, ak.added_at, '') AS updated_at,
           ak.current_position,
           ak.current_position - ak.previous_position AS position_change
    ${keywordJoins(true)}
  )
`;

export function readKeywordPage(
  db: Database.Database,
  country: string,
  appId: string,
  query: Record<string, string>
) {
  const tableView = query.view === "table";
  const parsed = parseKeywordPagedQuery(query);
  const where = buildPagedKeywordWhereClause(parsed);
  const orderBy = buildPagedKeywordOrderClause(parsed.sortBy, parsed.sortDir);
  const appScope = JSON.stringify([country, appId]);

  const {
    summary,
    filteredTotalCount,
    totalPages,
    page,
    rows,
    associationRows,
  } = db.transaction(() => {
    const cache = cacheForSnapshot(db);
    const summary = cacheCount(
      cache?.summary,
      appScope,
      () =>
        db
          .prepare(
            `
          SELECT COUNT(*) AS total_count,
                 COUNT(f.stage) AS failed_count,
                 COUNT(*) FILTER (WHERE f.stage IS NULL AND k.difficulty_score IS NULL) AS pending_count
          ${keywordJoins(true)}
        `
          )
          .get(country, appId) as KeywordPagedSummaryRow
    );
    const filteredTotalCount =
      where.clause === "1=1"
        ? Number(summary?.total_count ?? 0)
        : cacheCount(
            cache?.filtered,
            JSON.stringify([appScope, where.clause, where.args]),
            () => {
              const result = db
                .prepare(
                  `
            ${scopedSql}
            SELECT COUNT(*) AS total_count FROM scoped WHERE ${where.clause}
          `
                )
                .get(country, appId, ...where.args) as
                | { total_count: number }
                | undefined;
              return Number(result?.total_count ?? 0);
            }
          );

    const totalPages = Math.max(
      1,
      Math.ceil(filteredTotalCount / parsed.pageSize)
    );
    const page = Math.min(parsed.page, totalPages);
    const keys = db
      .prepare(
        `
        ${scopedSql}
        SELECT normalized_keyword FROM scoped WHERE ${where.clause}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `
      )
      .all(
        country,
        appId,
        ...where.args,
        parsed.pageSize,
        (page - 1) * parsed.pageSize
      ) as Array<{ normalized_keyword: string }>;

    const rows: KeywordPagedRow[] = [];
    let associationRows: AppAssociationRow[] = [];
    if (keys.length > 0) {
      const keywords = keys.map(({ normalized_keyword }) => normalized_keyword);
      const placeholders = keywords.map(() => "?").join(", ");
      const details = tableView
        ? ""
        : `,
          k.min_difficulty_score, k.keyword_match,
          COALESCE(k.ordered_app_ids, '[]') AS ordered_app_ids,
          COALESCE(k.created_at, f.updated_at, ak.added_at, '') AS created_at,
          COALESCE(k.order_expires_at, f.updated_at, ak.added_at, '') AS order_expires_at,
          COALESCE(k.popularity_expires_at, f.updated_at, ak.added_at, '') AS popularity_expires_at,
          f.reason_code AS failure_reason_code, f.message AS failure_message,
          f.status_code AS failure_status_code, f.retryable AS failure_retryable,
          f.attempts AS failure_attempts, f.request_id AS failure_request_id,
          f.updated_at AS failure_updated_at
        `;
      const selectedRows = db
        .prepare(
          `
          SELECT ak.keyword AS normalized_keyword,
                 COALESCE(k.keyword, ak.keyword) AS keyword,
                 k.popularity, k.difficulty_score, k.app_count, k.is_brand_keyword,
                 COALESCE(ak.is_favorite, 0) AS is_favorite,
                 ak.notes, ak.association_id, ak.added_at, ak.previous_position, ak.current_position,
                 COALESCE(k.updated_at, f.updated_at, ak.added_at, '') AS updated_at,
                 f.stage AS failure_stage
                 ${details}
          ${keywordJoins(false)}
            AND ak.keyword IN (${placeholders})
        `
        )
        .all(country, appId, ...keywords) as KeywordPagedRow[];
      const rowsByKeyword = new Map(
        selectedRows.map((row) => [row.normalized_keyword, row])
      );
      for (const keyword of keywords) rows.push(rowsByKeyword.get(keyword)!);

      if (!tableView) {
        associationRows = db
          .prepare(
            `
            SELECT app_id, keyword, previous_position
            FROM app_keywords
            WHERE country = ? AND keyword IN (${placeholders})
          `
          )
          .all(country, ...keywords) as AppAssociationRow[];
      }
    }
    return {
      summary,
      filteredTotalCount,
      totalPages,
      page,
      rows,
      associationRows,
    };
  })();

  const associationsByKeyword = new Map<string, AppAssociationRow[]>();
  for (const association of associationRows) {
    const existing = associationsByKeyword.get(association.keyword);
    if (existing) {
      existing.push(association);
    } else {
      associationsByKeyword.set(association.keyword, [association]);
    }
  }

  const items = rows.map((row) => {
    const fields = {
      keyword: row.keyword,
      normalizedKeyword: row.normalized_keyword,
      country,
      popularity: row.popularity,
      difficultyScore: row.difficulty_score,
      isBrandKeyword:
        row.is_brand_keyword == null ? null : row.is_brand_keyword === 1,
      appCount: row.app_count,
      isFavorite: row.is_favorite === 1,
      notes: row.notes,
      associationId: row.association_id,
      addedAt: row.added_at,
      updatedAt: row.updated_at,
      keywordStatus:
        row.failure_stage != null
          ? "failed"
          : row.difficulty_score == null
            ? "pending"
            : "ok",
    };
    if (tableView) {
      return {
        ...fields,
        positions: [
          {
            appId,
            previousPosition: row.previous_position,
            currentPosition: row.current_position,
          },
        ],
      };
    }

    const orderedAppIds = parseOrderedAppIds(row.ordered_app_ids);
    const assocs = associationsByKeyword.get(row.normalized_keyword) ?? [];
    const positions = assocs.map((association) => ({
      appId: association.app_id,
      previousPosition: association.previous_position,
      currentPosition: (() => {
        const idx = orderedAppIds.indexOf(association.app_id);
        return idx >= 0 ? idx + 1 : null;
      })(),
    }));
    const failure =
      row.failure_stage != null
        ? {
            stage:
              row.failure_stage === "popularity" ? "popularity" : "enrichment",
            reasonCode: row.failure_reason_code ?? "UNKNOWN",
            message: row.failure_message ?? "Keyword processing failed.",
            statusCode: row.failure_status_code,
            retryable: row.failure_retryable === 1,
            attempts: row.failure_attempts ?? 1,
            requestId: row.failure_request_id,
            updatedAt: row.failure_updated_at ?? row.updated_at,
          }
        : null;
    return {
      ...fields,
      minDifficultyScore: row.min_difficulty_score,
      keywordMatch: row.keyword_match ?? "none",
      orderedAppIds,
      createdAt: row.created_at,
      orderExpiresAt: row.order_expires_at,
      popularityExpiresAt: row.popularity_expires_at,
      failure,
      positions,
    };
  });

  return {
    success: true,
    data: {
      items,
      page,
      pageSize: parsed.pageSize,
      totalCount: filteredTotalCount,
      totalPages,
      hasPrevPage: page > 1,
      hasNextPage: page < totalPages,
      associatedCount: Number(summary?.total_count ?? 0),
      failedCount: Number(summary?.failed_count ?? 0),
      pendingCount: Number(summary?.pending_count ?? 0),
    },
  };
}
