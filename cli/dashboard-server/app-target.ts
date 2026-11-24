import { getOwnedAppById } from "../db/owned-apps";

export type AppTarget = { appId: string; instanceId: string };

export function requireAppRecord(appId: string, instanceId?: string, country?: string) {
  const app = getOwnedAppById(appId, country);
  if (instanceId !== undefined && app?.instanceId !== instanceId) {
    throw Object.assign(
      new Error("This app was removed or re-added. Reload the dashboard before retrying."),
      { code: "APP_CHANGED" }
    );
  }
  if (!app) {
    throw Object.assign(new Error("App not found."), { code: "NOT_FOUND" });
  }
  return app;
}

export function resolveAppTarget(appId: string, instanceId?: string): AppTarget {
  return { appId, instanceId: requireAppRecord(appId, instanceId).instanceId };
}

export function isAppChangedError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "APP_CHANGED";
}
