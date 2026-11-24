import type { StoredOwnedApp } from "../db/types";
import { runDashboardDbTask } from "./dashboard-db";
import { fetchOwnedAppSnapshotsFromApi } from "./owned-app-details";

const MAX_ACTIVE_METADATA_LOOKUPS = 4;
type AppInstance = Pick<StoredOwnedApp, "id" | "instanceId">;
type HydrationResult = StoredOwnedApp | undefined;

export function createOwnedAppMetadataHydrator({
  country,
  maxAgeMs,
  onRefreshError,
}: {
  country: string;
  maxAgeMs: number;
  onRefreshError: (error: unknown, appId: string) => void;
}) {
  let activeCount = 0;
  const queued: Array<{ instanceId: string; start: () => void }> = [];
  const pendingByInstance = new Map<string, Promise<HydrationResult>>();
  let sidebarRefresh: Promise<StoredOwnedApp[]> | undefined;

  function dispatch(): void {
    if (activeCount < MAX_ACTIVE_METADATA_LOOKUPS) queued.shift()?.start();
  }

  function hydrate(app: AppInstance, background: boolean): Promise<HydrationResult> {
    const pending = pendingByInstance.get(app.instanceId);
    if (pending) {
      if (!background) {
        const index = queued.findIndex(({ instanceId }) => instanceId === app.instanceId);
        if (index > 0) queued.unshift(queued.splice(index, 1)[0]);
      }
      return pending;
    }

    const lookup = new Promise<HydrationResult>((resolve, reject) => {
      const start = () => {
        activeCount++;
        void (async () => {
          const snapshots = await fetchOwnedAppSnapshotsFromApi(country, [app.id]);
          const snapshot = snapshots.find(({ id }) => id === app.id);
          if (!snapshot) return undefined;
          const updated = await runDashboardDbTask(
            "updateOwnedAppSnapshots",
            [country, [{ ...snapshot, instanceId: app.instanceId }]],
            { background }
          );
          return updated[0];
        })()
          .then(resolve, reject)
          .finally(() => {
            activeCount--;
            pendingByInstance.delete(app.instanceId);
            dispatch();
          });
      };
      const job = { instanceId: app.instanceId, start };
      if (background) queued.push(job);
      else queued.unshift(job);
    });
    pendingByInstance.set(app.instanceId, lookup);
    dispatch();
    return lookup;
  }

  async function refreshStaleApps(): Promise<StoredOwnedApp[]> {
    const apps = await runDashboardDbTask("ownedAppsForMetadata", [country]);
    const cutoff = Date.now() - maxAgeMs;
    const results = await Promise.all(apps
      .filter((app) => {
        const fetchedAt = Date.parse(app.lastFetchedAt ?? "");
        return app.kind === "owned" && (!Number.isFinite(fetchedAt) || fetchedAt <= cutoff);
      })
      .map((app) => hydrate(app, true).catch((error) => {
        onRefreshError(error, app.id);
        return undefined;
      })));
    return results.filter((app) => app !== undefined);
  }

  return {
    hydrate,
    refreshSidebar: () => {
      sidebarRefresh ??= refreshStaleApps().finally(() => {
        sidebarRefresh = undefined;
      });
      return sidebarRefresh;
    },
  };
}
