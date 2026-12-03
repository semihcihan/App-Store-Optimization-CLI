import { randomUUID } from "node:crypto";
import { createAppKeywords, deleteAppKeywords } from "../db/app-keywords";
import { getOwnedAppById } from "../db/owned-apps";
import { getDb } from "../db/store";
import { normalizeKeyword } from "../domain/keywords/policy";
import type { AppTarget } from "./app-target";

export type KeywordTarget = {
  keyword: string;
  associationId: string | null;
  removalId: string | null;
};

export type KeywordTargets = { country: string; targets: KeywordTarget[] };
export type AppKeywordTargets = { app: AppTarget; scope: KeywordTargets };

export const scopedKeywordWrites = new Set<string>([
  "clearFailures",
  "commitOrderRefresh",
  "persistFailures",
  "persistPendingEnrichmentFailures",
  "upsertPopularityOnly",
  "upsertKeywordItems",
]);

export type KeywordWriteItem = string | { keyword: string; normalizedKeyword?: string };

export function keywordForWrite(item: KeywordWriteItem): string {
  return normalizeKeyword(typeof item === "string" ? item : item.normalizedKeyword ?? item.keyword);
}

export function readKeywordTargets(appId: string, country: string, keywords: string[]): KeywordTarget[] {
  const read = getDb().prepare(`
    SELECT
      (SELECT association_id FROM app_keywords
       WHERE app_id = @appId AND country = @country AND keyword = @keyword) AS associationId,
      (SELECT removal_id FROM app_keyword_removals
       WHERE app_id = @appId AND country = @country AND keyword = @keyword) AS removalId
  `);
  return keywords.map((keyword) => ({
    keyword,
    ...read.get({ appId, country, keyword }) as Omit<KeywordTarget, "keyword">,
  }));
}

export function readFailedKeywordTargets(appId: string, country: string): KeywordTarget[] {
  return getDb().prepare(`
    SELECT ak.keyword AS keyword, ak.association_id AS associationId, NULL AS removalId
    FROM aso_keyword_failures f JOIN app_keywords ak
      ON ak.country = f.country AND ak.keyword = f.normalized_keyword
    WHERE f.country = ? AND ak.app_id = ?
    ORDER BY ak.keyword
  `).all(country, appId) as KeywordTarget[];
}

export function matchingKeywordTargets(appId: string, { country, targets }: KeywordTargets): KeywordTarget[] {
  const current = readKeywordTargets(appId, country, targets.map(({ keyword }) => keyword));
  return targets.filter((target, index) => {
    const actual = current[index];
    return actual.associationId === target.associationId &&
      (target.associationId !== null || actual.removalId === target.removalId);
  });
}

export function matchingAppKeywordTargets(scopes: AppKeywordTargets[]): AppKeywordTargets[] {
  return scopes.flatMap(({ app, scope }) => {
    if (getOwnedAppById(app.appId)?.instanceId !== app.instanceId) return [];
    const targets = matchingKeywordTargets(app.appId, scope);
    return targets.length ? [{ app, scope: { country: scope.country, targets } }] : [];
  });
}

// The worker calls these functions in the app's write transaction.
export function commitKeywordAdd(appId: string, scope: KeywordTargets): KeywordTarget[] {
  const matching = matchingKeywordTargets(appId, scope);
  const inserted = createAppKeywords(appId, matching.map(({ keyword }) => keyword), scope.country);
  return readKeywordTargets(appId, scope.country, inserted);
}

export function commitKeywordRemoval(
  appId: string,
  country: string,
  keywords: string[],
  associationIds?: Record<string, string>
): { removedCount: number; acceptedKeywords: string[] } {
  const normalized = [...new Set(keywords.map(normalizeKeyword).filter(Boolean))];
  const acceptedKeywords = readKeywordTargets(appId, country, normalized)
    .filter(({ keyword, associationId }) =>
      !Object.prototype.hasOwnProperty.call(associationIds ?? {}, keyword) || associationIds?.[keyword] === associationId)
    .map(({ keyword }) => keyword);
  const record = getDb().prepare(`
    INSERT INTO app_keyword_removals (app_id, country, keyword, removal_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (app_id, country, keyword) DO UPDATE SET removal_id = excluded.removal_id
  `);
  const removalId = randomUUID();
  for (const keyword of acceptedKeywords) record.run(appId, country, keyword, removalId);
  return { removedCount: deleteAppKeywords(appId, acceptedKeywords, country), acceptedKeywords };
}
