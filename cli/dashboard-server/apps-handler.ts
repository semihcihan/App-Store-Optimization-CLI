import * as http from "http";
import { runDashboardDbTask } from "./dashboard-db";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import type { StoredOwnedApp } from "../db/types";
import { requireAppRecord, resolveAppTarget } from "./app-target";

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
  hydrateOwnedApp: (app: StoredOwnedApp) => Promise<StoredOwnedApp | undefined>;
  hydrationCountry: string;
};

type DeleteAppRequest = {
  appId?: string;
  instanceId?: string;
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
      const app = await runDashboardDbTask("createOwnedAppIfMissing", [appId, country]);
      try {
        await deps.hydrateOwnedApp(app);
      } catch (error) {
        deps.reportDashboardError(error, {
          method: "POST",
          path: "/api/apps",
          phase: "manual-app-hydration",
          appId,
          country,
        });
      }

      const current = requireAppRecord(appId, app.instanceId, country);
      deps.sendJson(res, 201, {
        success: true,
        data: {
          id: appId,
          name: current.name,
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

    const app = resolveAppTarget(appId, body.instanceId);
    const removedKeywordCount = await runDashboardDbTask("deleteApp", [appId], { app });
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
