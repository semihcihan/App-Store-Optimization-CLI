import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbForTests, getDb } from "../db/store";
import { readKeywordPage } from "./keyword-page";

it("returns one page snapshot when another connection edits between statements", () => {
  const directory = mkdtempSync(join(tmpdir(), "aso-page-snapshot-"));
  const previousPath = process.env.ASO_DB_PATH;
  process.env.ASO_DB_PATH = join(directory, "keywords.sqlite");
  let writer: Database.Database | undefined;
  let reader: Database.Database | undefined;

  try {
    const initialized = getDb();
    initialized.exec(`
      INSERT INTO app_keywords (app_id, keyword, country, is_favorite, notes, previous_position)
      VALUES ('app-1', 'a', 'US', 0, '', NULL),
             ('app-1', 'z', 'US', 1, 'before', 3),
             ('app-2', 'z', 'US', 0, '', 7),
             ('app-1', 'z', 'GB', 1, 'other country', 4);
    `);
    writer = new Database(process.env.ASO_DB_PATH);
    let edited = false;
    const edit = writer.transaction(() => {
      writer!.exec(`
        DELETE FROM app_keywords WHERE app_id = 'app-1' AND keyword = 'a';
        DELETE FROM app_keywords WHERE app_id = 'app-2' AND keyword = 'z';
        UPDATE app_keywords SET is_favorite = 0, notes = 'after'
        WHERE app_id = 'app-1' AND keyword = 'z' AND country = 'US';
      `);
      edited = true;
    });
    reader = new Database(process.env.ASO_DB_PATH, { readonly: true });
    const query = {
      page: "2",
      pageSize: "1",
      sortBy: "keyword",
      sortDir: "asc",
      keyword: "%",
    };
    const prepare = reader.prepare.bind(reader);
    const prepareSpy = jest.spyOn(reader, "prepare").mockImplementation((sql) => {
      // Commit after the summary count has established the read snapshot.
      if (sql.includes("SELECT COUNT(*) AS total_count FROM scoped")) {
        edit();
      }
      return prepare(sql);
    });
    const before = readKeywordPage(reader, "US", "app-1", query).data;
    prepareSpy.mockRestore();
    expect(edited).toBe(true);
    expect(before).toMatchObject({
      page: 2,
      totalCount: 2,
      totalPages: 2,
      associatedCount: 2,
      pendingCount: 2,
      items: [
        {
          keyword: "z",
          isFavorite: true,
          notes: "before",
          positions: expect.arrayContaining([
            expect.objectContaining({ appId: "app-1", previousPosition: 3 }),
            expect.objectContaining({ appId: "app-2", previousPosition: 7 }),
          ]),
        },
      ],
    });

    expect(readKeywordPage(reader, "US", "app-1", query).data).toMatchObject({
      page: 1,
      totalPages: 1,
      totalCount: 1,
      associatedCount: 1,
      pendingCount: 1,
      items: [
        {
          keyword: "z",
          isFavorite: false,
          notes: "after",
          positions: [
            expect.objectContaining({ appId: "app-1", previousPosition: 3 }),
          ],
        },
      ],
    });
    const otherCountry = readKeywordPage(reader, "GB", "app-1", query).data;
    expect(otherCountry.items[0].notes).toBe("other country");
  } finally {
    reader?.close();
    writer?.close();
    closeDbForTests();
    if (previousPath === undefined) delete process.env.ASO_DB_PATH;
    else process.env.ASO_DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});

it("preserves table filtering, ordering, and numbered pages while returning compact rows", () => {
  const directory = mkdtempSync(join(tmpdir(), "aso-page-filters-"));
  const previousPath = process.env.ASO_DB_PATH;
  process.env.ASO_DB_PATH = join(directory, "keywords.sqlite");

  try {
    const db = getDb();
    db.exec(`
      INSERT INTO app_keywords (app_id, keyword, country, is_favorite, notes, previous_position, added_at)
      VALUES ('owned', 'alpha', 'US', 1, 'Full note' || char(10) || 'second line', 4, '2026-01-03'),
             ('owned', 'bravo', 'US', 0, '', 1, '2026-01-01'),
             ('owned', 'charlie', 'US', 0, '', 2, NULL),
             ('owned', 'delta', 'US', 0, '', NULL, '2026-01-03'),
             ('owned', 'failure', 'US', 0, '', NULL, '2026-01-01'),
             ('owned', 'foxtrot', 'US', 0, '', 1, '2026-01-02'),
             ('research', 'alpha', 'US', 0, 'Research note', NULL, '2026-01-07');

      INSERT INTO aso_keywords (
        country, normalized_keyword, keyword, popularity, difficulty_score,
        app_count, is_brand_keyword, ordered_app_ids, created_at, updated_at,
        order_expires_at, popularity_expires_at
      ) VALUES
        ('US', 'alpha', 'Echo', 55, 20, 12, 1, '["other","owned"]', '', '2026-01-06', '', ''),
        ('US', 'bravo', 'echo', 55, 20, 5, 0, '["owned"]', '', '2026-01-05', '', ''),
        ('US', 'charlie', 'Zulu', 20, 60, 12, NULL, '["other"]', '', '2026-01-02', '', ''),
        ('US', 'foxtrot', 'Beta', 90, 10, 3, 0, '["other","owned"]', '', '2026-01-04', '', '');

      INSERT INTO aso_keyword_failures (
        country, normalized_keyword, keyword, status, stage, reason_code, message,
        retryable, attempts, updated_at
      ) VALUES ('US', 'failure', 'failure', 'failed', 'popularity', 'ERROR', 'Failure detail', 1, 1, '2026-01-02');
    `);
    const tablePage = (query: Record<string, string>) =>
      readKeywordPage(db, "US", "owned", { view: "table", ...query }).data;
    const keys = ({ items }: ReturnType<typeof tablePage>) =>
      items.map(({ normalizedKeyword }) => normalizedKeyword);

    const sorts: Array<[string, string, string[]]> = [
      [
        "keyword",
        "asc",
        ["foxtrot", "delta", "alpha", "bravo", "failure", "charlie"],
      ],
      [
        "popularity",
        "asc",
        ["charlie", "alpha", "bravo", "foxtrot", "delta", "failure"],
      ],
      [
        "popularity",
        "desc",
        ["foxtrot", "alpha", "bravo", "charlie", "delta", "failure"],
      ],
      [
        "difficulty",
        "asc",
        ["foxtrot", "alpha", "bravo", "charlie", "delta", "failure"],
      ],
      [
        "appCount",
        "asc",
        ["foxtrot", "bravo", "alpha", "charlie", "delta", "failure"],
      ],
      [
        "rank",
        "asc",
        ["bravo", "foxtrot", "alpha", "delta", "failure", "charlie"],
      ],
      [
        "change",
        "desc",
        ["foxtrot", "bravo", "alpha", "delta", "failure", "charlie"],
      ],
      [
        "addedAt",
        "asc",
        ["bravo", "failure", "foxtrot", "delta", "alpha", "charlie"],
      ],
      [
        "updatedAt",
        "desc",
        ["alpha", "bravo", "foxtrot", "delta", "failure", "charlie"],
      ],
    ];
    for (const [sortBy, sortDir, expected] of sorts) {
      const pages = ["1", "2", "99"].map((page) =>
        tablePage({ sortBy, sortDir, page, pageSize: "2" })
      );
      expect(pages.map(({ page }) => page)).toEqual([1, 2, 3]);
      expect(pages.flatMap(keys)).toEqual(expected);
      expect(pages[2]).toMatchObject({
        totalCount: 6,
        totalPages: 3,
        associatedCount: 6,
        failedCount: 1,
        pendingCount: 1,
        hasNextPage: false,
        hasPrevPage: true,
      });
    }

    const combined = tablePage({
      keyword: " eChO ",
      minPopularity: "50",
      maxDifficulty: "21",
      brand: "brand",
      favorite: "favorite",
      minRank: "3",
      maxRank: "1",
    });
    expect(combined.totalCount).toBe(1);
    expect(combined.items[0]).toEqual({
      keyword: "Echo",
      normalizedKeyword: "alpha",
      associationId: expect.stringMatching(/^[0-9a-f]{32}$/),
      country: "US",
      popularity: 55,
      difficultyScore: 20,
      appCount: 12,
      isBrandKeyword: true,
      isFavorite: true,
      notes: "Full note\nsecond line",
      addedAt: "2026-01-03",
      updatedAt: "2026-01-06",
      keywordStatus: "ok",
      positions: [{ appId: "owned", previousPosition: 4, currentPosition: 2 }],
    });
    expect(
      keys(
        tablePage({
          brand: "non_brand",
          favorite: "non_favorite",
          maxRank: "2",
        })
      )
    ).toEqual(["bravo"]);
    expect(keys(tablePage({ maxDifficulty: "20" }))).toEqual([
      "foxtrot",
      "delta",
      "failure",
    ]);
    expect(tablePage({ minPopularity: "90" }).totalCount).toBe(0);
    expect(tablePage({ keyword: "failure" }).items[0].keywordStatus).toBe(
      "failed"
    );
    expect(tablePage({ keyword: "delta" }).items[0].keywordStatus).toBe(
      "pending"
    );

    const full = readKeywordPage(db, "US", "owned", {
      favorite: "favorite",
    }).data;
    expect(full.items[0]).toMatchObject({
      orderedAppIds: ["other", "owned"],
      positions: expect.arrayContaining([
        { appId: "owned", previousPosition: 4, currentPosition: 2 },
        { appId: "research", previousPosition: null, currentPosition: null },
      ]),
    });
    expect(
      readKeywordPage(db, "US", "research", { view: "table" }).data.items[0]
    ).toMatchObject({
      notes: "Research note",
      isFavorite: false,
      positions: [
        { appId: "research", previousPosition: null, currentPosition: null },
      ],
    });

    db.exec(`INSERT INTO aso_keyword_failures (
      country, normalized_keyword, keyword, status, stage, reason_code, message,
      retryable, attempts, updated_at
    ) VALUES ('US', 'alpha', 'Echo', 'failed', 'order', 'ORDER_REFRESH_FAILED', 'Rank lookup failed', 1, 1, '2026-01-08')`);
    expect(tablePage({ favorite: "favorite" })).toMatchObject({
      failedCount: 2,
      items: [{ difficultyScore: 20, keywordStatus: "failed", failureStage: "order" }],
    });
    expect(readKeywordPage(db, "US", "owned", { favorite: "favorite" }).data.items[0])
      .toMatchObject({ difficultyScore: 20, failure: { stage: "order" } });
  } finally {
    closeDbForTests();
    if (previousPath === undefined) delete process.env.ASO_DB_PATH;
    else process.env.ASO_DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});
