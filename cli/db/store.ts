import * as fs from "fs";
import * as path from "path";
import Database from "better-sqlite3";
import { ASO_ENV } from "../shared/aso-env";
import { migrateAppKeywordRanks } from "./app-keyword-ranks";
let db: Database.Database | null = null;
let initializedOptions: { readonly?: boolean; timeout?: number } | undefined;

export function useInitializedDatabase(options: { readonly?: boolean; timeout?: number }): void {
  initializedOptions = options;
  if (db && options.timeout !== undefined) {
    db.pragma(`busy_timeout = ${options.timeout}`);
  }
  if (db && options.readonly) db.pragma("query_only = ON");
}

function ensureAppKeywordFavoriteColumn(database: Database.Database): void {
  const columns = database
    .prepare(`PRAGMA table_info(app_keywords)`)
    .all() as Array<{ name?: string }>;
  const hasFavoriteColumn = columns.some((column) => column.name === "is_favorite");
  if (!hasFavoriteColumn) {
    database.exec(
      `ALTER TABLE app_keywords
       ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0`
    );
  }
}

function ensureAppKeywordNotesColumn(database: Database.Database): void {
  const columns = database
    .prepare(`PRAGMA table_info(app_keywords)`)
    .all() as Array<{ name?: string }>;
  if (!columns.some((column) => column.name === "notes")) {
    database.exec(`ALTER TABLE app_keywords ADD COLUMN notes TEXT NOT NULL DEFAULT ''`);
  }
}

function ensureInstanceIds(database: Database.Database, table: "owned_apps" | "app_keywords"): void {
  const column = table === "owned_apps" ? "instance_id" : "association_id";
  const hasColumn = () => (database.pragma(`table_info(${table})`) as Array<{ name: string }>)
    .some(({ name }) => name === column);
  if (hasColumn()) return;
  database.transaction(() => {
    if (hasColumn()) return;
    database.exec(`
      ALTER TABLE ${table} ADD COLUMN ${column} TEXT NOT NULL DEFAULT '';
      UPDATE ${table} SET ${column} = lower(hex(randomblob(16)));
      CREATE TRIGGER ${table}_assign_${column}
      AFTER INSERT ON ${table} WHEN NEW.${column} = ''
      BEGIN
        UPDATE ${table} SET ${column} = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid;
      END;
    `);
  }).immediate();
}

function initializeDatabase(database: Database.Database): void {
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.exec(`
    CREATE TABLE IF NOT EXISTS owned_apps (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('owned', 'research')),
      name TEXT NOT NULL,
      icon_json TEXT,
      instance_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16))))
    );
    CREATE INDEX IF NOT EXISTS idx_owned_apps_kind
      ON owned_apps(kind);

    CREATE TABLE IF NOT EXISTS owned_app_country_ratings (
      app_id TEXT NOT NULL,
      country TEXT NOT NULL,
      average_user_rating REAL,
      user_rating_count INTEGER,
      previous_average_user_rating REAL,
      previous_user_rating_count INTEGER,
      expires_at TEXT,
      last_fetched_at TEXT,
      PRIMARY KEY (app_id, country),
      FOREIGN KEY (app_id) REFERENCES owned_apps(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_owned_app_country_ratings_country
      ON owned_app_country_ratings(country);
    CREATE INDEX IF NOT EXISTS idx_owned_app_country_ratings_app
      ON owned_app_country_ratings(app_id);

    CREATE TABLE IF NOT EXISTS aso_keywords (
      country TEXT NOT NULL,
      normalized_keyword TEXT NOT NULL,
      keyword TEXT NOT NULL,
      popularity REAL NOT NULL,
      difficulty_score REAL,
      min_difficulty_score REAL,
      is_brand_keyword INTEGER,
      app_count INTEGER,
      keyword_match TEXT CHECK (keyword_match IN (
        'none',
        'titleExactPhrase',
        'titleAllWords',
        'subtitleExactPhrase',
        'combinedPhrase',
        'subtitleAllWords'
      )),
      ordered_app_ids TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      order_expires_at TEXT NOT NULL,
      popularity_expires_at TEXT NOT NULL,
      PRIMARY KEY (country, normalized_keyword)
    );
    CREATE INDEX IF NOT EXISTS idx_aso_keywords_country_order_expires
      ON aso_keywords(country, order_expires_at);

    CREATE TABLE IF NOT EXISTS aso_apps (
      country TEXT NOT NULL,
      app_id TEXT NOT NULL,
      name TEXT NOT NULL,
      subtitle TEXT,
      average_user_rating REAL NOT NULL,
      user_rating_count INTEGER NOT NULL,
      release_date TEXT,
      current_version_release_date TEXT,
      publisher_name TEXT,
      icon_json TEXT,
      icon_artwork_json TEXT,
      additional_localizations_json TEXT,
      expires_at TEXT,
      PRIMARY KEY (country, app_id)
    );

    CREATE TABLE IF NOT EXISTS sensor_tower_app_metrics (
      app_id TEXT PRIMARY KEY,
      last_month_downloads TEXT NOT NULL,
      last_month_revenue TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_keywords (
      app_id TEXT NOT NULL,
      keyword TEXT NOT NULL,
      country TEXT NOT NULL,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      previous_position INTEGER,
      added_at TEXT,
      association_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
      PRIMARY KEY (app_id, keyword, country)
    );
    CREATE INDEX IF NOT EXISTS idx_app_keywords_country_app
      ON app_keywords(country, app_id);
    CREATE INDEX IF NOT EXISTS idx_app_keywords_country_keyword
      ON app_keywords(country, keyword);
    CREATE TABLE IF NOT EXISTS app_keyword_removals (
      app_id TEXT NOT NULL REFERENCES owned_apps(id) ON DELETE CASCADE,
      country TEXT NOT NULL,
      keyword TEXT NOT NULL,
      removal_id TEXT NOT NULL,
      PRIMARY KEY (app_id, country, keyword)
    );
    CREATE TABLE IF NOT EXISTS app_keyword_position_history (
      app_id TEXT NOT NULL,
      keyword TEXT NOT NULL,
      country TEXT NOT NULL,
      position INTEGER,
      captured_at TEXT NOT NULL,
      PRIMARY KEY (app_id, keyword, country, captured_at)
    );
    CREATE INDEX IF NOT EXISTS idx_app_keyword_position_history_lookup
      ON app_keyword_position_history(country, app_id, keyword, captured_at);

    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS aso_keyword_failures (
      country TEXT NOT NULL,
      normalized_keyword TEXT NOT NULL,
      keyword TEXT NOT NULL,
      status TEXT NOT NULL,
      stage TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      message TEXT NOT NULL,
      status_code INTEGER,
      retryable INTEGER NOT NULL,
      attempts INTEGER NOT NULL,
      request_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (country, normalized_keyword)
    );
    CREATE INDEX IF NOT EXISTS idx_aso_keyword_failures_country_stage
      ON aso_keyword_failures(country, stage);
  `);
  ensureInstanceIds(database, "owned_apps");
  ensureInstanceIds(database, "app_keywords");
  const columns = database.prepare("PRAGMA table_info(app_keywords)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("is_favorite") || !names.has("notes")) {
    database.transaction(() => {
      ensureAppKeywordFavoriteColumn(database);
      ensureAppKeywordNotesColumn(database);
    }).immediate();
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_app_keywords_country_app_favorite
      ON app_keywords(country, app_id, is_favorite);
    CREATE INDEX IF NOT EXISTS idx_aso_keywords_dashboard_page
      ON aso_keywords(
        country, normalized_keyword, keyword, popularity, difficulty_score, app_count, is_brand_keyword, updated_at
      );
  `);
  migrateAppKeywordRanks(database);
}

export function getDbPath(): string {
  return ASO_ENV.dbPath;
}

export function getDb(): Database.Database {
  if (db) {
    return db;
  }
  const dbPath = getDbPath();
  if (!initializedOptions) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const database = new Database(
    dbPath,
    initializedOptions && { ...initializedOptions, fileMustExist: true }
  );
  try {
    if (initializedOptions) database.pragma("foreign_keys = ON");
    else initializeDatabase(database);
    db = database;
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function closeDbForTests(): void {
  db?.close();
  db = null;
  initializedOptions = undefined;
}
