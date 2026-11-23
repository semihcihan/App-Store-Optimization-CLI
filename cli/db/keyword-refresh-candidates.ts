import type Database from "better-sqlite3";
import { normalizeKeyword } from "../domain/keywords/policy";
import { KEYWORD_MATCH_TYPES } from "../shared/aso-keyword-match";
import { isFreshIso } from "../shared/aso-keyword-validity";

export type KeywordRefreshItem = {
  keyword: string;
  popularity: number;
};

export function readKeywordRefreshCandidates(
  db: Database.Database,
  country: string,
  includeResearch: boolean,
  nowMs: number
): KeywordRefreshItem[] {
  // Older databases can contain mixed-case associations and noncanonical timestamps.
  db.function(
    "aso_normalize_keyword",
    { deterministic: true },
    normalizeKeyword
  );
  db.function(
    "aso_expiry_is_fresh",
    { deterministic: true },
    (expiry: string | undefined, referenceMs: number) =>
      Number(isFreshIso(expiry, referenceMs))
  );
  const matchTypes = KEYWORD_MATCH_TYPES.map(() => "?").join(", ");
  return db
    .prepare(
      `
    WITH associated_keywords AS (
      SELECT aso_normalize_keyword(association.keyword) AS normalized_keyword,
             MAX(app.kind = 'owned') AS has_owned_app
      FROM owned_apps AS app
      JOIN app_keywords AS association ON association.app_id = app.id
      WHERE association.country = ?
        AND (app.kind = 'owned' OR (? AND app.kind = 'research'))
      GROUP BY 1
    )
    SELECT keyword.keyword, keyword.popularity
    FROM associated_keywords AS associated
    JOIN aso_keywords AS keyword
      ON keyword.country = ? AND keyword.normalized_keyword = associated.normalized_keyword
    WHERE associated.normalized_keyword <> ''
      AND keyword.popularity BETWEEN ? AND ?
      AND (
        keyword.difficulty_score IS NULL
        OR keyword.min_difficulty_score IS NULL
        OR keyword.app_count IS NULL
        OR keyword.keyword_match IS NULL
        OR keyword.keyword_match NOT IN (${matchTypes})
        OR NOT aso_expiry_is_fresh(keyword.popularity_expires_at, ?)
        OR (associated.has_owned_app AND NOT aso_expiry_is_fresh(keyword.order_expires_at, ?))
      )
    ORDER BY keyword.keyword COLLATE NOCASE, keyword.normalized_keyword
  `
    )
    .all(
      country,
      Number(includeResearch),
      country,
      -Number.MAX_VALUE,
      Number.MAX_VALUE,
      ...KEYWORD_MATCH_TYPES,
      nowMs,
      nowMs
    ) as KeywordRefreshItem[];
}
