import { randomUUID } from "node:crypto";
import {
  deleteAppKeywordsByAppId,
  getAppLastKeywordAddedAtMap,
  setAppKeywordFavorite,
  setAppKeywordNotes,
} from "../db/app-keywords";
import {
  readKeywordRefreshCandidates,
  type KeywordRefreshItem,
} from "../db/keyword-refresh-candidates";
import {
  createOwnedAppIfMissing,
  deleteOwnedAppById,
  getOwnedAppById,
  listOwnedApps,
  upsertOwnedApps,
  updateOwnedAppSnapshots,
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
import { requireAppRecord, type AppTarget } from "./app-target";
import {
  commitKeywordAdd,
  commitKeywordRemoval,
  keywordForWrite,
  matchingAppKeywordTargets,
  matchingKeywordTargets,
  readFailedKeywordTargets,
  readKeywordTargets,
  scopedKeywordWrites,
  type AppKeywordTargets,
  type KeywordTargets,
  type KeywordWriteItem,
} from "./keyword-targets";

// Keep the selection on the refresh worker. Batches share its snapshot without
// keeping a SQLite read transaction open during network calls.
let refreshSelection: { id: string; items: KeywordRefreshItem[] } | undefined;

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
    query: Record<string, string>,
    hasPendingAdd = false
  ) => JSON.stringify(readKeywordPage(getDb(), country, appId, query, hasPendingAdd)),
  readKeywordTargets,
  readFailedKeywordTargets,
  matchingKeywordTargets,
  matchingAppKeywordTargets: (scopes: AppKeywordTargets[]) =>
    getDb().transaction(() => matchingAppKeywordTargets(scopes))(),
  keywordRetryResult: (appId: string, scope: KeywordTargets) => {
    const targets = matchingKeywordTargets(appId, scope);
    const failed = new Set(readFailedKeywordTargets(appId, scope.country).map(({ keyword }) => keyword));
    const failedCount = targets.filter(({ keyword }) => failed.has(keyword)).length;
    return { retriedCount: targets.length, succeededCount: targets.length - failedCount, failedCount };
  },
  sidebarApps: (hydrationCountry: string, keywordCountry: string) =>
    getDb().transaction(() => {
      const lastAddedAt = getAppLastKeywordAddedAtMap(keywordCountry);
      return listOwnedApps(hydrationCountry).map((app) => ({
        ...app,
        lastKeywordAddedAt: lastAddedAt.get(app.id) ?? null,
      }));
    })(),
  ownedAppsForMetadata: listOwnedApps,
  refreshCandidates: (
    country: string,
    includeResearch: boolean,
    nowMs: number
  ) => {
    const items = readKeywordRefreshCandidates(
      getDb(),
      country,
      includeResearch,
      nowMs
    );
    const id = randomUUID();
    refreshSelection = { id, items };
    return { id, count: items.length };
  },
  refreshCandidateBatch: (id: string, offset: number, limit: number) => {
    if (refreshSelection?.id !== id) {
      throw new Error(
        "Startup refresh candidate selection is no longer available."
      );
    }
    return refreshSelection.items.slice(offset, offset + limit);
  },
  releaseRefreshCandidates: (id: string) => {
    if (refreshSelection?.id === id) refreshSelection = undefined;
  },
  commitKeywordAdd,
  commitKeywordRemoval,
  setAppKeywordFavorite,
  setAppKeywordNotes,
  ensureDefaultResearchAppExists,
  createResearchApp: (slug: string, name: string) => {
    return getDb().transaction(() => {
      ensureDefaultResearchAppExists();
      const baseId = `research:${slug}`;
      let id = baseId;
      for (let suffix = 2; getOwnedAppById(id); suffix++) {
        id = `${baseId}-${suffix}`;
      }
      upsertOwnedApps([{ id, kind: "research", name }]);
      return id;
    }).immediate();
  },
  deleteApp: (appId: string) => {
    const db = getDb();
    return db.transaction(() => {
      if (!deleteOwnedAppById(appId)) return null;
      db.prepare("DELETE FROM app_keyword_position_history WHERE app_id = ?").run(appId);
      return deleteAppKeywordsByAppId(appId);
    }).immediate();
  },
  createOwnedAppIfMissing,
  updateOwnedAppSnapshots,
  clearFailures: keywordWriteRepository.clearFailures.bind(
    keywordWriteRepository
  ),
  persistFailures: keywordWriteRepository.persistFailures.bind(
    keywordWriteRepository
  ),
  commitOrderRefresh:
    keywordWriteRepository.commitOrderRefresh.bind(keywordWriteRepository),
  persistPendingEnrichmentFailures:
    keywordWriteRepository.persistPendingEnrichmentFailures.bind(keywordWriteRepository),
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
  [K in DashboardDbTaskName]: {
    name: K; args: DashboardDbArgs<K>; app?: AppTarget; keywords?: KeywordTargets;
    keywordScopes?: AppKeywordTargets[];
  };
}[DashboardDbTaskName];

export type DashboardDbResponse =
  | { ok: true; result: DashboardDbResult<DashboardDbTaskName> }
  | { ok: false; message: string; code?: string };

const scopedReads = new Set<DashboardDbTaskName>([
  "keywordPage", "readKeywordTargets", "readFailedKeywordTargets", "matchingKeywordTargets", "keywordRetryResult",
]);

export function executeDashboardDbTask<K extends DashboardDbTaskName>(
  name: K,
  args: DashboardDbArgs<K>,
  app?: AppTarget,
  keywords?: KeywordTargets,
  keywordScopes?: AppKeywordTargets[]
): DashboardDbResult<K> {
  const task = dashboardDbTasks[name] as (
    ...input: DashboardDbArgs<K>
  ) => DashboardDbResult<K>;
  function writeMatchingKeywords(scopes: KeywordTargets[]) {
    const validKeywords = new Set(scopes.flatMap(({ targets }) => targets.map(({ keyword }) => keyword)));
    const items = (args[1] as KeywordWriteItem[]).filter((item) => validKeywords.has(keywordForWrite(item)));
    return task(...[args[0], items, ...args.slice(2)] as DashboardDbArgs<K>);
  }
  if (keywordScopes && scopedKeywordWrites.has(name)) {
    return getDb().transaction(() => writeMatchingKeywords(
      matchingAppKeywordTargets(keywordScopes).map(({ scope }) => scope)
    )).immediate();
  }
  if (!app) return task(...args);
  // The app check and mutation must share the same SQLite transaction.
  const transaction = getDb().transaction(() => {
    requireAppRecord(app.appId, app.instanceId);
    if (keywords) {
      const current = matchingKeywordTargets(app.appId, keywords);
      if (scopedKeywordWrites.has(name)) {
        return writeMatchingKeywords([{ country: keywords.country, targets: current }]);
      }
      if (current.length !== keywords.targets.length) {
        throw Object.assign(new Error("This keyword was removed or re-added. Reload its page and try again."), {
          code: "KEYWORD_CHANGED",
        });
      }
    }
    return task(...args);
  });
  return scopedReads.has(name) ? transaction() : transaction.immediate();
}
