import * as http from "http";
import { runDashboardDbTask } from "./dashboard-db";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import type { OwnedAppSnapshot } from "./owned-app-details";

type ManualAppAddRequest =
  | {
      type: "app";
      appId?: string;
    }
  | {
      type: "research";
      name?: string;
    };

type CreateAppsHandlersDeps = {
  parseJsonBody: <T>(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => Promise<T | null>;
  sendJson: (res: http.ServerResponse, status: number, data: unknown) => void;
  sendApiError: (
    res: http.ServerResponse,
    status: number,
    errorCode: string,
    message: string
  ) => void;
  reportDashboardError: (
    error: unknown,
    metadata: Record<string, unknown>
  ) => void;
  fetchOwnedAppSnapshotsFromApi: (
    country: string,
    appIds: string[]
  ) => Promise<OwnedAppSnapshot[]>;
  hydrationCountry: string;
};

type DeleteAppRequest = {
  appId?: string;
};

function normalizeAppId(input: string | undefined): string {
  return (input ?? "").trim();
}

function isNumericAppId(appId: string): boolean {
  return /^\d+$/.test(appId);
}

function slugifyResearchName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
  return base || "research";
}

export function createAppsHandlers(deps: CreateAppsHandlersDeps) {
  async function handleApiAppsPost(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<ManualAppAddRequest>(req, res);
    if (!body) {
      return;
    }

    if (!body || (body.type !== "app" && body.type !== "research")) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Invalid request. type must be 'app' or 'research'."
      );
      return;
    }

    if (body.type === "app") {
      const appId = normalizeAppId(body.appId);
      if (!appId || !isNumericAppId(appId)) {
        deps.sendApiError(res, 400, "INVALID_REQUEST", "App ID must be numeric.");
        return;
      }

      const country = deps.hydrationCountry;
      await runDashboardDbTask("upsertOwnedApps", [[{ id: appId, kind: "owned", name: appId }]]);
      let hydratedName = appId;
      try {
        const snapshots = await deps.fetchOwnedAppSnapshotsFromApi(country, [appId]);
        if (snapshots.length > 0) {
          await runDashboardDbTask("upsertOwnedAppSnapshots", [country, snapshots]);
          const first = snapshots[0];
          if (first?.name?.trim()) {
            hydratedName = first.name.trim();
          }
        }
      } catch (error) {
        deps.reportDashboardError(error, {
          method: "POST",
          path: "/api/apps",
          phase: "manual-app-hydration",
          appId,
          country,
        });
      }

      deps.sendJson(res, 201, {
        success: true,
        data: {
          id: appId,
          name: hydratedName,
        },
      });
      return;
    }

    const name = (body.name ?? "").trim();
    if (!name) {
      deps.sendApiError(res, 400, "INVALID_REQUEST", "Research name is required.");
      return;
    }

    const slug = slugifyResearchName(name);
    const id = await runDashboardDbTask("createResearchApp", [slug, name]);
    deps.sendJson(res, 201, {
      success: true,
      data: {
        id,
        name,
      },
    });
  }

  async function handleApiAppsDelete(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<DeleteAppRequest>(req, res);
    if (!body) {
      return;
    }

    const appId = normalizeAppId(body.appId);
    if (!appId) {
      deps.sendApiError(res, 400, "INVALID_REQUEST", "App ID is required.");
      return;
    }

    if (appId === DEFAULT_RESEARCH_APP_ID) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Default Research app cannot be deleted."
      );
      return;
    }

    const removedKeywordCount = await runDashboardDbTask("deleteApp", [appId, deps.hydrationCountry]);
    if (removedKeywordCount === null) {
      deps.sendApiError(res, 404, "NOT_FOUND", "App not found.");
      return;
    }

    deps.sendJson(res, 200, {
      success: true,
      data: {
        id: appId,
        removedKeywordCount,
      },
    });
  }

  return {
    handleApiAppsPost,
    handleApiAppsDelete,
  };
}
