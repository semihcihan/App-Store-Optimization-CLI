import Database from "better-sqlite3";
import { migrateAppKeywordRanks } from "./app-keyword-ranks";

it("backfills ranks in a legacy schema and maintains them through direct SQLite writes", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE app_keywords (
        app_id TEXT, keyword TEXT, country TEXT, PRIMARY KEY (app_id, keyword, country)
      );
      CREATE TABLE aso_keywords (
        normalized_keyword TEXT, country TEXT, ordered_app_ids TEXT,
        PRIMARY KEY (country, normalized_keyword)
      );
      INSERT INTO app_keywords VALUES ('123', 'term', 'US'), ('123', 'term', 'GB');
      INSERT INTO aso_keywords VALUES ('term', 'US', '[456, 123, "123"]');
    `);

    migrateAppKeywordRanks(db);
    migrateAppKeywordRanks(db);
    const ranks = () =>
      db
        .prepare(
          "SELECT app_id, country, current_position FROM app_keywords ORDER BY country, app_id"
        )
        .all();

    expect(ranks()).toEqual([
      { app_id: "123", country: "GB", current_position: null },
      { app_id: "123", country: "US", current_position: 2 },
    ]);
    db.exec(
      "UPDATE aso_keywords SET ordered_app_ids = '[123, 456]' WHERE country = 'US'"
    );
    db.exec(
      "INSERT INTO app_keywords (app_id, keyword, country) VALUES ('456', 'term', 'US')"
    );
    db.exec(
      "INSERT INTO aso_keywords VALUES ('term', 'GB', '\"not an array\"')"
    );
    expect(ranks()).toEqual([
      { app_id: "123", country: "GB", current_position: null },
      { app_id: "123", country: "US", current_position: 1 },
      { app_id: "456", country: "US", current_position: 2 },
    ]);
    db.exec(`
      UPDATE app_keywords SET app_id = '789' WHERE app_id = '123' AND country = 'US';
      UPDATE aso_keywords SET ordered_app_ids = 'broken JSON' WHERE country = 'US';
      UPDATE aso_keywords SET ordered_app_ids = '[789]' WHERE country = 'US';
      DELETE FROM aso_keywords WHERE country = 'US';
    `);
    expect(ranks()).toEqual([
      { app_id: "123", country: "GB", current_position: null },
      { app_id: "456", country: "US", current_position: null },
      { app_id: "789", country: "US", current_position: null },
    ]);
  } finally {
    db.close();
  }
});
