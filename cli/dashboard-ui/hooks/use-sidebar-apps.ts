import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_RESEARCH_APP_ID } from "../../shared/aso-research";
import { apiGet, apiWrite, toActionableErrorMessage } from "../app-helpers";
import type { AddCandidate } from "./use-add-app-search";

const SELECTED_APP_STORAGE_KEY = "aso-dashboard:selected-app-id";

export type AppItem = {
  id: string;
  instanceId?: string;
  kind: "owned" | "research";
  name: string;
  averageUserRating?: number | null;
  userRatingCount?: number | null;
  previousAverageUserRating?: number | null;
  previousUserRatingCount?: number | null;
  icon?: Record<string, unknown>;
  expiresAt?: string | null;
  lastFetchedAt?: string | null;
  lastKeywordAddedAt?: string | null;
};

type AppMetadata = Omit<AppItem, "lastKeywordAddedAt">;

function mergeAppMetadata(apps: AppItem[], updates: AppMetadata[]): AppItem[] {
  const byId = new Map(updates.map((app) => [app.id, app]));
  return apps.map((app) => {
    const update = byId.get(app.id);
    if (!app.instanceId || update?.instanceId !== app.instanceId) return app;
    const previousFetch = Date.parse(app.lastFetchedAt ?? "");
    const updateFetch = Date.parse(update.lastFetchedAt ?? "");
    if (!Number.isFinite(updateFetch) || (Number.isFinite(previousFetch) && updateFetch <= previousFetch)) {
      return app;
    }
    return { ...app, ...update, lastKeywordAddedAt: app.lastKeywordAddedAt };
  });
}

function getSavedSelection() {
  try {
    return localStorage.getItem(SELECTED_APP_STORAGE_KEY) || DEFAULT_RESEARCH_APP_ID;
  } catch {
    return DEFAULT_RESEARCH_APP_ID;
  }
}

async function addCandidate(candidate: AddCandidate) {
  if (candidate.type === "app") {
    const appId = candidate.appId?.trim() ?? "";
    if (!/^\d+$/.test(appId)) throw new Error("App ID must be numeric.");
    return apiWrite<{ id: string }>("POST", "/api/apps", { type: "app", appId });
  }
  const name = candidate.name?.trim() ?? "";
  if (!name) throw new Error("Research name is required.");
  return apiWrite<{ id: string }>("POST", "/api/apps", { type: "research", name });
}

export function useSidebarApps(showError: (message: string) => void) {
  const [apps, setApps] = useState<AppItem[]>([]);
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const [selectedAppId, setSelectedAppId] = useState(getSavedSelection);
  const selection = useRef({ id: selectedAppId, revision: 0 });
  const requestId = useRef(0);
  const latestResult = useRef<{ requestId: number; list: AppItem[] } | null>(null);

  const selectApp = useCallback((id: string) => {
    if (selection.current.id === id) return;
    selection.current = { id, revision: selection.current.revision + 1 };
    setSelectedAppId(id);
  }, []);

  const loadApps = useCallback(async (signal?: AbortSignal): Promise<void> => {
    const id = ++requestId.current;
    const cached = await apiGet<AppItem[]>("/api/apps", signal);
    const latest = latestResult.current;
    if (signal?.aborted || (latest && id < latest.requestId)) return;

    // A cached read can finish after hydration published newer metadata.
    const list = latest ? mergeAppMetadata(cached, latest.list) : cached;
    latestResult.current = { requestId: id, list };
    setApps(list);
    if (!list.some((app) => app.id === selection.current.id)) {
      const fallback = list.find((app) => app.id === DEFAULT_RESEARCH_APP_ID)
        ?? list.find((app) => app.kind === "research")
        ?? list[0];
      selectApp(fallback?.id ?? DEFAULT_RESEARCH_APP_ID);
    }
    setIsInitialLoad(false);
  }, [selectApp]);

  useEffect(() => {
    const controller = new AbortController();
    void loadApps(controller.signal).catch((error) => {
      if (controller.signal.aborted || latestResult.current) return;
      showError(toActionableErrorMessage(error, "Failed to load dashboard"));
      setIsInitialLoad(false);
    });
    return () => controller.abort();
  }, [loadApps, showError]);

  const hasHydratableApps = apps.some((app) => app.kind === "owned" && app.instanceId);
  useEffect(() => {
    if (!hasHydratableApps) return;
    const controller = new AbortController();
    void apiGet<AppMetadata[]>("/api/apps/metadata", controller.signal)
      .then((updates) => {
        const latest = latestResult.current;
        if (controller.signal.aborted || !latest || updates.length === 0) return;
        const list = mergeAppMetadata(latest.list, updates);
        latestResult.current = { ...latest, list };
        setApps(list);
      })
      .catch(() => {
        // Cached apps remain usable when hydration fails.
      });
    return () => controller.abort();
  }, [hasHydratableApps]);

  useEffect(() => {
    try {
      localStorage.setItem(SELECTED_APP_STORAGE_KEY, selectedAppId);
    } catch {
      // The in-memory selection still works when storage is unavailable.
    }
  }, [selectedAppId]);

  const addApps = async (candidates: AddCandidate[]) => {
    const revision = selection.current.revision;
    const addedIds: string[] = [];
    const succeededKeys: string[] = [];
    const failedErrors: unknown[] = [];

    for (const candidate of candidates) {
      try {
        const { id } = await addCandidate(candidate);
        addedIds.push(id);
        succeededKeys.push(candidate.key);
      } catch (error) {
        failedErrors.push(error);
      }
    }

    await loadApps();
    if (selection.current.revision === revision) {
      const list = latestResult.current?.list;
      const addedId = addedIds.slice().reverse().find((id) => list?.some((app) => app.id === id));
      if (addedId) selectApp(addedId);
    }
    return { succeededKeys, failedErrors };
  };

  const deleteApp = useCallback(async (appId: string, instanceId?: string) => {
    await apiWrite("DELETE", "/api/apps", { appId, instanceId });
    await loadApps();
  }, [loadApps]);

  const sidebar = useMemo(() => {
    const ownedApps = apps.filter((app) => app.kind === "owned");
    return {
      ownedApps,
      researchApps: apps.filter((app) => app.kind === "research"),
      existingOwnedAppIds: new Set(ownedApps.map((app) => app.id)),
      hasAnyAddedNonDefaultApp: apps.some((app) => app.id !== DEFAULT_RESEARCH_APP_ID),
      hasAnyAddedKeyword: apps.some((app) => Boolean(app.lastKeywordAddedAt)),
    };
  }, [apps]);

  return {
    ...sidebar,
    selectedAppId,
    selectedApp: apps.find((app) => app.id === selectedAppId),
    isInitialLoad,
    selectApp,
    loadApps,
    addApps,
    deleteApp,
  };
}
