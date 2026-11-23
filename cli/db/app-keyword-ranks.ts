import type Database from "better-sqlite3";

function rankInOrder(order: string, appId: string): string {
  return `(
    SELECT CAST(entry.key AS INTEGER) + 1
    FROM json_each(CASE WHEN json_valid(${order}) THEN ${order} ELSE '[]' END) AS entry
    WHERE typeof(entry.key) = 'integer' AND CAST(entry.value AS TEXT) = ${appId}
    LIMIT 1
  )`;
}

const rankForAssociation = `(
  SELECT ${rankInOrder("k.ordered_app_ids", "app_keywords.app_id")}
  FROM aso_keywords AS k
  WHERE k.country = app_keywords.country AND k.normalized_keyword = app_keywords.keyword
)`;
const updateNewAssociation = `
  UPDATE app_keywords SET current_position = ${rankForAssociation}
  WHERE app_id = NEW.app_id AND keyword = NEW.keyword AND country = NEW.country;
`;
const updateNewKeyword = `
  UPDATE app_keywords
  SET current_position = ${rankInOrder("NEW.ordered_app_ids", "app_id")}
  WHERE country = NEW.country AND keyword = NEW.normalized_keyword;
`;

export function migrateAppKeywordRanks(db: Database.Database): void {
  const installed = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'app_keyword_rank_after_keyword_delete'"
  );
  if (installed.get()) return;
  db.transaction(() => {
    if (installed.get()) return;
    db.exec(`
      ALTER TABLE app_keywords ADD COLUMN current_position INTEGER;
      UPDATE app_keywords SET current_position = ${rankForAssociation};

      CREATE TRIGGER app_keyword_rank_after_association_insert
      AFTER INSERT ON app_keywords BEGIN
        ${updateNewAssociation}
      END;

      CREATE TRIGGER app_keyword_rank_after_association_key_update
      AFTER UPDATE OF app_id, keyword, country ON app_keywords BEGIN
        ${updateNewAssociation}
      END;

      CREATE TRIGGER app_keyword_rank_after_keyword_insert
      AFTER INSERT ON aso_keywords BEGIN
        ${updateNewKeyword}
      END;

      CREATE TRIGGER app_keyword_rank_after_keyword_update
      AFTER UPDATE OF ordered_app_ids, country, normalized_keyword ON aso_keywords
      WHEN OLD.ordered_app_ids IS NOT NEW.ordered_app_ids
        OR OLD.country IS NOT NEW.country
        OR OLD.normalized_keyword IS NOT NEW.normalized_keyword
      BEGIN
        UPDATE app_keywords SET current_position = NULL
        WHERE country = OLD.country AND keyword = OLD.normalized_keyword
          AND (country <> NEW.country OR keyword <> NEW.normalized_keyword);
        ${updateNewKeyword}
      END;

      CREATE TRIGGER app_keyword_rank_after_keyword_delete
      AFTER DELETE ON aso_keywords BEGIN
        UPDATE app_keywords SET current_position = NULL
        WHERE country = OLD.country AND keyword = OLD.normalized_keyword;
      END;
    `);
  }).immediate();
}
