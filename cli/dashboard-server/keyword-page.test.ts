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
    const prepare = initialized.prepare.bind(initialized);
    const prepareSpy = jest
      .spyOn(initialized, "prepare")
      .mockImplementationOnce((sql) => {
        const statement = prepare(sql);
        const get = statement.get.bind(statement);
        jest.spyOn(statement, "get").mockImplementationOnce((...args) => {
          const result = get(...args);
          edit();
          return result;
        });
        return statement;
      });
    const query = {
      page: "2",
      pageSize: "1",
      sortBy: "keyword",
      sortDir: "asc",
    };

    const before = readKeywordPage(initialized, "US", "app-1", query).data;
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

    expect(
      readKeywordPage(initialized, "US", "app-1", query).data
    ).toMatchObject({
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
    const otherCountry = readKeywordPage(
      initialized,
      "GB",
      "app-1",
      query
    ).data;
    expect(otherCountry.items[0].notes).toBe("other country");
  } finally {
    writer?.close();
    closeDbForTests();
    if (previousPath === undefined) delete process.env.ASO_DB_PATH;
    else process.env.ASO_DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});
