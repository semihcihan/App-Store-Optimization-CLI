import {
  createAppKeywords,
  deleteAppKeywords,
  deleteAppKeywordsByAppId,
  getAppLastKeywordAddedAtMap,
  listAllAppKeywords,
  listByApp,
  setAppKeywordFavorite,
  setAppKeywordNotes,
} from "../db/app-keywords";
import { listKeywords } from "../db/aso-keywords";
import {
  deleteOwnedAppById,
  getOwnedAppById,
  listOwnedAppIdsByKind,
  upsertOwnedApps,
  upsertOwnedAppSnapshots,
} from "../db/owned-apps";
import { upsertCompetitorAppDocs } from "../db/aso-apps";
import { upsertSensorTowerAppMetrics } from "../db/sensor-tower-app-metrics";
import { setMetadataValue } from "../db/metadata";
import { persistAppleRetryCooldown } from "../services/runtime/apple-retry-cooldown";
import { getDb } from "../db/store";
import { keywordWriteRepository } from "../services/keywords/keyword-write-repository";
import {
  DEFAULT_RESEARCH_APP_ID,
  DEFAULT_RESEARCH_APP_NAME,
} from "../shared/aso-research";
import { readKeywordPage } from "./keyword-page";
import { selectKeywordRefreshCandidates } from "./startup-refresh-manager";

export function ensureDefaultResearchAppExists(): void {
  if (!getOwnedAppById(DEFAULT_RESEARCH_APP_ID)) {
    upsertOwnedApps([
      {
        id: DEFAULT_RESEARCH_APP_ID,
        kind: "research",
        name: DEFAULT_RESEARCH_APP_NAME,
      },
    ]);
  }
}

export const dashboardDbTasks = {
  initialize: () => {
    getDb();
  },
  keywordPage: (
    country: string,
    appId: string,
    query: Record<string, string>
  ) => JSON.stringify(readKeywordPage(getDb(), country, appId, query)),
  keywordsToAdd: (appId: string, country: string, keywords: string[]) => {
    const existing = new Set(
      listByApp(appId, country).map((row) => row.keyword.trim().toLowerCase())
    );
    return keywords.filter((keyword) => !existing.has(keyword));
  },
  lastKeywordAddedAt: getAppLastKeywordAddedAtMap,
  refreshCandidates: (
    country: string,
    includeResearch: boolean,
    nowMs: number
  ) =>
    getDb().transaction(() => {
      const ownedAppIds = listOwnedAppIdsByKind("owned");
      const researchAppIds = includeResearch
        ? listOwnedAppIdsByKind("research")
        : [];
      return selectKeywordRefreshCandidates({
        keywords: listKeywords(country),
        appKeywords: listAllAppKeywords(country),
        associatedAppIds: new Set([...ownedAppIds, ...researchAppIds]),
        orderRelevantAppIds: new Set(ownedAppIds),
        nowMs,
      });
    })(),
  createAppKeywords,
  deleteAppKeywords,
  setAppKeywordFavorite,
  setAppKeywordNotes,
  ensureDefaultResearchAppExists,
  createResearchApp: (slug: string, name: string) => {
    ensureDefaultResearchAppExists();
    const baseId = `research:${slug}`;
    let id = baseId;
    for (let suffix = 2; getOwnedAppById(id); suffix++) {
      id = `${baseId}-${suffix}`;
    }
    upsertOwnedApps([{ id, kind: "research", name }]);
    return id;
  },
  deleteApp: (appId: string, country: string) => {
    if (!getOwnedAppById(appId, country)) return null;
    const removedKeywordCount = deleteAppKeywordsByAppId(appId);
    return deleteOwnedAppById(appId) > 0 ? removedKeywordCount : null;
  },
  upsertOwnedApps,
  upsertOwnedAppSnapshots,
  clearFailures: keywordWriteRepository.clearFailures.bind(
    keywordWriteRepository
  ),
  persistFailures: keywordWriteRepository.persistFailures.bind(
    keywordWriteRepository
  ),
  upsertPopularityOnly: keywordWriteRepository.upsertPopularityOnly.bind(
    keywordWriteRepository
  ),
  upsertKeywordItems: keywordWriteRepository.upsertKeywordItems.bind(
    keywordWriteRepository
  ),
  upsertCompetitorDocs: keywordWriteRepository.upsertCompetitorDocs.bind(
    keywordWriteRepository
  ),
  upsertCompetitorAppDocs,
  upsertSensorTowerAppMetrics,
  persistAppleRetryCooldown,
  setMetadataValue,
};

export type DashboardDbTaskName = keyof typeof dashboardDbTasks;
export type DashboardDbArgs<K extends DashboardDbTaskName> = Parameters<
  (typeof dashboardDbTasks)[K]
>;
export type DashboardDbResult<K extends DashboardDbTaskName> = ReturnType<
  (typeof dashboardDbTasks)[K]
>;

export type DashboardDbRequest = {
  [K in DashboardDbTaskName]: { name: K; args: DashboardDbArgs<K> };
}[DashboardDbTaskName];

export type DashboardDbResponse =
  | { ok: true; result: DashboardDbResult<DashboardDbTaskName> }
  | { ok: false; message: string; code?: string };

export function executeDashboardDbTask<K extends DashboardDbTaskName>(
  name: K,
  args: DashboardDbArgs<K>
): DashboardDbResult<K> {
  const task = dashboardDbTasks[name] as (
    ...input: DashboardDbArgs<K>
  ) => DashboardDbResult<K>;
  return task(...args);
}
