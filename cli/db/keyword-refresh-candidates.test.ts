import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeKeyword } from "../domain/keywords/policy";
import { listKeywords, upsertKeywords } from "./aso-keywords";
import { listAllAppKeywords } from "./app-keywords";
import { upsertOwnedApps } from "./owned-apps";
import { closeDbForTests, getDb } from "./store";
import { readKeywordRefreshCandidates } from "./keyword-refresh-candidates";
import {
  isCompleteStoredAsoKeyword,
  isStoredKeywordOrderFresh,
  isStoredKeywordPopularityFresh,
} from "../shared/aso-keyword-validity";

it("matches the previous refresh selection for current and legacy keywords", () => {
  const directory = mkdtempSync(join(tmpdir(), "aso-refresh-candidates-"));
  const originalPath = process.env.ASO_DB_PATH;
  process.env.ASO_DB_PATH = join(directory, "keywords.sqlite");
  try {
    const db = getDb();
    const now = Date.parse("2026-03-07T00:00:00.000Z");
    const stale = new Date(now).toISOString();
    const fresh = new Date(now + 1).toISOString();

    upsertOwnedApps([
      { id: "owned", kind: "owned", name: "Owned" },
      { id: "research", kind: "research", name: "Research" },
    ]);

    const keywords = [
      { keyword: "Fresh" },
      { keyword: "Order-expired", orderExpiresAt: stale },
      { keyword: "Order-expired-research", orderExpiresAt: stale },
      { keyword: "Popularity-expired-research", popularityExpiresAt: stale },
      { keyword: "Incomplete-difficulty", difficultyScore: null },
      { keyword: "Incomplete-min-difficulty", minDifficultyScore: null },
      { keyword: "Incomplete-match", keywordMatch: null },
      { keyword: "Incomplete-app-count", appCount: null },
      { keyword: "Missing-ranks", orderedAppIds: [] },
      { keyword: "Legacy Élan", orderExpiresAt: "2026-03-06T19:00:00-05:00" },
      { keyword: "Unparseable-expiry", popularityExpiresAt: "unknown" },
      { keyword: "Owned-in-other-country", orderExpiresAt: stale },
      { keyword: "Deleted-app", popularityExpiresAt: stale },
      {
        keyword: "Infinite-popularity",
        popularity: Infinity,
        popularityExpiresAt: stale,
      },
      { keyword: "Text-popularity", popularityExpiresAt: stale },
      { keyword: "Legacy-unknown-match" },
    ];
    upsertKeywords(
      "US",
      keywords.map((overrides) => ({
        popularity: 10,
        difficultyScore: 6,
        minDifficultyScore: 0,
        appCount: 0,
        keywordMatch: "none",
        orderedAppIds: ["owned"],
        orderExpiresAt: fresh,
        popularityExpiresAt: fresh,
        ...overrides,
      }))
    );

    const addAssociation = db.prepare(
      "INSERT INTO app_keywords(app_id, keyword, country) VALUES (?, ?, ?)"
    );
    for (const { keyword } of keywords) {
      if (keyword === "Legacy Élan") {
        addAssociation.run("owned", "\tLEGACY ÉLAN\u00a0", "US");
      } else if (keyword === "Owned-in-other-country") {
        addAssociation.run("owned", normalizeKeyword(keyword), "GB");
        addAssociation.run("research", normalizeKeyword(keyword), "US");
      } else if (keyword === "Deleted-app") {
        addAssociation.run("deleted", normalizeKeyword(keyword), "US");
      } else {
        addAssociation.run(
          keyword.endsWith("-research") ? "research" : "owned",
          normalizeKeyword(keyword),
          "US"
        );
      }
    }
    addAssociation.run("research", "order-expired", "US");
    addAssociation.run("owned", "pending-without-metrics-row", "US");
    db.exec(`
      PRAGMA ignore_check_constraints = ON;
      UPDATE aso_keywords SET keyword_match = 'retired' WHERE normalized_keyword = 'legacy-unknown-match';
      UPDATE aso_keywords SET popularity = 'unknown' WHERE normalized_keyword = 'text-popularity';
      PRAGMA ignore_check_constraints = OFF;
    `);

    const associations = listAllAppKeywords("US");
    const ownedTerms = new Set(
      associations
        .filter((row) => row.appId === "owned")
        .map((row) => normalizeKeyword(row.keyword))
    );
    const matches: Record<string, string[]> = {};
    for (const research of [true, false]) {
      const eligibleTerms = new Set(
        associations
          .filter(
            (row) =>
              row.appId === "owned" || (research && row.appId === "research")
          )
          .map((row) => normalizeKeyword(row.keyword))
      );
      const previous = listKeywords("US")
        .filter(
          (row) =>
            eligibleTerms.has(row.normalizedKeyword) &&
            Number.isFinite(row.popularity) &&
            (!isCompleteStoredAsoKeyword(row) ||
              !isStoredKeywordPopularityFresh(row, now) ||
              (ownedTerms.has(row.normalizedKeyword) &&
                !isStoredKeywordOrderFresh(row, now)))
        )
        .map(({ keyword, popularity }) => ({ keyword, popularity }));
      const result = readKeywordRefreshCandidates(db, "US", research, now);
      expect(result).toEqual(previous);
      matches[String(research)] = result.map((candidate) => candidate.keyword);
    }
    expect(matches.true).toEqual([
      "Incomplete-app-count",
      "Incomplete-difficulty",
      "Incomplete-match",
      "Incomplete-min-difficulty",
      "Legacy Élan",
      "Legacy-unknown-match",
      "Order-expired",
      "Popularity-expired-research",
      "Unparseable-expiry",
    ]);
    expect(matches.false).toEqual(
      matches.true.filter(
        (keyword) => keyword !== "Popularity-expired-research"
      )
    );
  } finally {
    closeDbForTests();
    if (originalPath === undefined) delete process.env.ASO_DB_PATH;
    else process.env.ASO_DB_PATH = originalPath;
    rmSync(directory, { recursive: true, force: true });
  }
});
