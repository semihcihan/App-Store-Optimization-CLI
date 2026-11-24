import { DEFAULT_ASO_COUNTRY, normalizeCountry } from "../domain/keywords/policy";
import type { OwnedAppKind, StoredOwnedApp } from "./types";
import { getDb } from "./store";

type OwnedAppRow = {
  id: string;
  instance_id: string;
  kind: string;
  name: string;
  icon_json: string | null;
  average_user_rating: number | null;
  user_rating_count: number | null;
  previous_average_user_rating: number | null;
  previous_user_rating_count: number | null;
  expires_at: string | null;
  last_fetched_at: string | null;
};

type OwnedAppCountryRatingRow = {
  average_user_rating: number | null;
  user_rating_count: number | null;
  previous_average_user_rating: number | null;
  previous_user_rating_count: number | null;
  expires_at: string | null;
  last_fetched_at: string | null;
};

function parseJsonObject(
  value: string | null
): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return undefined;
}

function toOwnedAppKind(value: string): OwnedAppKind {
  return value === "research" ? "research" : "owned";
}

function toStoredOwnedApp(row: OwnedAppRow): StoredOwnedApp {
  return {
    id: row.id,
    instanceId: row.instance_id,
    kind: toOwnedAppKind(row.kind),
    name: row.name,
    averageUserRating: row.average_user_rating,
    userRatingCount: row.user_rating_count,
    previousAverageUserRating: row.previous_average_user_rating,
    previousUserRatingCount: row.previous_user_rating_count,
    icon: parseJsonObject(row.icon_json),
    expiresAt: row.expires_at,
    lastFetchedAt: row.last_fetched_at,
  };
}

export function listOwnedApps(country: string = DEFAULT_ASO_COUNTRY): StoredOwnedApp[] {
  const db = getDb();
  const normalizedCountry = normalizeCountry(country);
  const rows = db
    .prepare(
      `SELECT app.id, app.instance_id, app.kind, app.name, app.icon_json,
              ratings.average_user_rating, ratings.user_rating_count,
              ratings.previous_average_user_rating, ratings.previous_user_rating_count,
              ratings.expires_at, ratings.last_fetched_at
       FROM owned_apps app
       LEFT JOIN owned_app_country_ratings ratings
         ON ratings.app_id = app.id
        AND ratings.country = ?
       ORDER BY app.name COLLATE NOCASE ASC`
    )
    .all(normalizedCountry) as OwnedAppRow[];
  return rows.map(toStoredOwnedApp);
}

export function listOwnedAppIdsByKind(kind: OwnedAppKind): string[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id
       FROM owned_apps
       WHERE kind = ?`
    )
    .all(kind) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

export function getOwnedAppById(
  id: string,
  country: string = DEFAULT_ASO_COUNTRY
): StoredOwnedApp | null {
  const db = getDb();
  const normalizedCountry = normalizeCountry(country);
  const row = db
    .prepare(
      `SELECT app.id, app.instance_id, app.kind, app.name, app.icon_json,
              ratings.average_user_rating, ratings.user_rating_count,
              ratings.previous_average_user_rating, ratings.previous_user_rating_count,
              ratings.expires_at, ratings.last_fetched_at
       FROM owned_apps app
       LEFT JOIN owned_app_country_ratings ratings
         ON ratings.app_id = app.id
        AND ratings.country = ?
       WHERE app.id = ?`
    )
    .get(normalizedCountry, id) as OwnedAppRow | undefined;
  return row ? toStoredOwnedApp(row) : null;
}

export function upsertOwnedApps(
  apps: Array<{ id: string; kind: OwnedAppKind; name: string }>
): void {
  if (apps.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO owned_apps (id, kind, name)
     VALUES (@id, @kind, @name)
     ON CONFLICT(id) DO UPDATE SET
       kind = excluded.kind,
       name = excluded.name`
  );

  const tx = db.transaction(() => {
    for (const app of apps) {
      stmt.run({
        id: app.id,
        kind: app.kind,
        name: app.name,
      });
    }
  });
  tx();
}

export function createOwnedAppIfMissing(id: string, country: string): StoredOwnedApp {
  const db = getDb();
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO owned_apps (id, kind, name) VALUES (?, 'owned', ?)
       ON CONFLICT(id) DO NOTHING`
    ).run(id, id);
    return getOwnedAppById(id, country)!;
  }).immediate();
}

export function updateOwnedAppSnapshots(
  country: string,
  apps: Array<{
    id: string;
    instanceId: string;
    name?: string;
    averageUserRating?: number | null;
    userRatingCount?: number | null;
    icon?: Record<string, unknown>;
    expiresAt?: string | null;
    fetchedAt?: string;
  }>
): StoredOwnedApp[] {
  if (apps.length === 0) return [];
  const db = getDb();
  const normalizedCountry = normalizeCountry(country);
  const selectOwnedStmt = db.prepare(
    `SELECT name, icon_json
     FROM owned_apps
     WHERE id = ? AND instance_id = ? AND kind = 'owned'`
  );
  const selectRatingStmt = db.prepare(
    `SELECT average_user_rating, user_rating_count,
            previous_average_user_rating, previous_user_rating_count,
            expires_at, last_fetched_at
     FROM owned_app_country_ratings
     WHERE app_id = ? AND country = ?`
  );
  const updateOwnedStmt = db.prepare(
    `UPDATE owned_apps SET name = @name, icon_json = @iconJson WHERE id = @id`
  );
  const upsertRatingsStmt = db.prepare(
    `INSERT INTO owned_app_country_ratings (
      app_id, country,
      average_user_rating, user_rating_count,
      previous_average_user_rating, previous_user_rating_count,
      expires_at, last_fetched_at
    )
    VALUES (
      @appId, @country,
      @averageUserRating, @userRatingCount,
      @previousAverageUserRating, @previousUserRatingCount,
      @expiresAt, @lastFetchedAt
    )
    ON CONFLICT(app_id, country) DO UPDATE SET
      average_user_rating = excluded.average_user_rating,
      user_rating_count = excluded.user_rating_count,
      previous_average_user_rating = excluded.previous_average_user_rating,
      previous_user_rating_count = excluded.previous_user_rating_count,
      expires_at = excluded.expires_at,
      last_fetched_at = excluded.last_fetched_at`
  );

  const tx = db.transaction(() => {
    const updatedApps: StoredOwnedApp[] = [];
    for (const app of apps) {
      const existingOwned = selectOwnedStmt.get(app.id, app.instanceId) as
        | { name: string; icon_json: string | null }
        | undefined;
      if (!existingOwned) continue;
      const existingRating = selectRatingStmt.get(
        app.id,
        normalizedCountry
      ) as OwnedAppCountryRatingRow | undefined;
      const now = app.fetchedAt ?? new Date().toISOString();

      const nextAverage =
        app.averageUserRating != null
          ? app.averageUserRating
          : existingRating?.average_user_rating ?? null;
      const nextCount =
        app.userRatingCount != null
          ? app.userRatingCount
          : existingRating?.user_rating_count ?? null;

      const previousAverage =
        app.averageUserRating != null && existingRating?.average_user_rating != null
          ? existingRating.average_user_rating
          : existingRating?.previous_average_user_rating ?? null;
      const previousCount =
        app.userRatingCount != null && existingRating?.user_rating_count != null
          ? existingRating.user_rating_count
          : existingRating?.previous_user_rating_count ?? null;

      const nextName =
        app.name?.trim() || existingOwned.name.trim() || app.id;

      const icon =
        app.icon ?? parseJsonObject(existingOwned.icon_json);

      updateOwnedStmt.run({
        id: app.id,
        name: nextName,
        iconJson: icon ? JSON.stringify(icon) : null,
      });

      upsertRatingsStmt.run({
        appId: app.id,
        country: normalizedCountry,
        averageUserRating: nextAverage,
        userRatingCount: nextCount,
        previousAverageUserRating: previousAverage,
        previousUserRatingCount: previousCount,
        expiresAt: app.expiresAt ?? existingRating?.expires_at ?? null,
        lastFetchedAt: now,
      });
      updatedApps.push(getOwnedAppById(app.id, normalizedCountry)!);
    }
    return updatedApps;
  });

  return tx.immediate();
}

export function deleteOwnedAppById(id: string): number {
  const db = getDb();
  const result = db
    .prepare(
      `DELETE FROM owned_apps
       WHERE id = ?`
    )
    .run(id);
  return result.changes;
}
