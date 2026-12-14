import * as http from "http";
import { randomUUID } from "node:crypto";
import { PopularityAuthRecovery } from "../../services/keywords/aso-popularity-service";
import type { DashboardSignIn } from "../auth-state";
import { logger } from "../../utils/logger";
import { listAppKeywordPositionHistory } from "../../db/app-keyword-position-history";
import { runDashboardDbTask } from "../dashboard-db";
import { sendJsonBody } from "../http-utils";
import { normalizeCountry, normalizeKeyword } from "../../domain/keywords/policy";
import { statusForDashboardErrorCode } from "../../domain/errors/dashboard-errors";
import type { AsoRouteDeps } from "./aso-route-types";
import { resolveAppTarget, type AppTarget } from "../app-target";
import { DEFAULT_RESEARCH_APP_ID } from "../../shared/aso-research";
import {
  createKeywordWorkflows,
  type AddKeywordsInput,
  type ForceRefreshInput,
  type KeywordWorkflowResult,
  type RetryKeywordsInput,
  type SelectedKeywordsInput,
} from "../keyword-workflows";

type KeywordWorkflowInput = AddKeywordsInput & RetryKeywordsInput & ForceRefreshInput;
type KeywordAction = "add" | "retry" | "force-refresh";
type PendingKeywordAction = {
  action: KeywordAction;
  scope?: Pick<KeywordWorkflowInput, "appId" | "country" | "instanceId">;
  read: () => Promise<DashboardSignIn | KeywordWorkflowResult<object>>;
  expiresAt?: number;
};

const COMPLETED_ACTION_TTL_MS = 5 * 60_000;
const MAX_COMPLETED_ACTIONS = 32;

const keywordErrorPaths = {
  "background-enrichment": "/aso/enrich",
  "background-order-refresh": "/aso/order-refresh",
  "background-keyword-persistence": "/api/aso/keywords",
  "force-refresh-batch": "/api/aso/keywords/force-refresh",
};

function isKeywordIdMap(value: unknown, allowNull: boolean): boolean {
  return value == null || (typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every((id) => typeof id === "string" || (allowNull && id === null)));
}

function parseForceRefreshSelections(value: unknown): SelectedKeywordsInput[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const selections: SelectedKeywordsInput[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return undefined;
    const { appId, instanceId, country, keywords, associationIds } = item;
    if (typeof appId !== "string" || !appId ||
        (instanceId !== undefined && typeof instanceId !== "string") ||
        typeof country !== "string" ||
        !Array.isArray(keywords) || keywords.some((keyword) => typeof keyword !== "string") ||
        !isKeywordIdMap(associationIds, false)) return undefined;
    selections.push({ appId, instanceId, country: normalizeCountry(country), keywords, associationIds });
  }
  return selections;
}

export function createKeywordHandlers(deps: AsoRouteDeps) {
  const workflows = createKeywordWorkflows({
    reportError: (error, details) => deps.reportDashboardError(error, {
      ...details, method: "POST", path: keywordErrorPaths[details.phase],
    }),
  });

  const pendingActions = new Map<string, PendingKeywordAction>();

  function sendSignInNeeded(res: http.ServerResponse, actionResumeId: string, operationId: string) {
    deps.sendJson(res, 409, {
      success: false,
      errorCode: "AUTH_IN_PROGRESS",
      error: "Reauthentication is in progress.",
      actionResumeId,
      operationId,
    });
  }

  function keywordWorkflowHandler<T extends object>(
    execute: (input: KeywordWorkflowInput, authRecovery?: PopularityAuthRecovery) => Promise<KeywordWorkflowResult<T>>,
    successStatus = 200,
    action?: KeywordAction
  ) {
    return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
      const body = await deps.parseJsonBody<Omit<Partial<KeywordWorkflowInput>, "selections"> & {
        actionResumeId?: unknown; selections?: unknown;
      }>(req, res);
      if (!body) return;
      if (action && body.actionResumeId !== undefined) {
        const id = body.actionResumeId;
        const pending = typeof id === "string" ? pendingActions.get(id) : undefined;
        const expired = pending?.expiresAt !== undefined && pending.expiresAt <= Date.now();
        if (typeof id !== "string" || !pending || pending.action !== action || expired) {
          if (typeof id === "string" && expired) pendingActions.delete(id);
          deps.sendApiError(res, 409, "RETRY_CHANGED", "This keyword action has expired.");
          return;
        }
        const outcome = await pending.read();
        if (res.destroyed) return;
        if ("operationId" in outcome) sendSignInNeeded(res, id, outcome.operationId);
        else sendWorkflowResult(res, successStatus, outcome, pending.scope);
        return;
      }

      const { appId, instanceId, country, keywords, associationIds, removalIds, retryResumeId } = body;
      const selections = action === "force-refresh" ? parseForceRefreshSelections(body.selections) : undefined;
      if ((appId != null && typeof appId !== "string") ||
          (instanceId !== undefined && typeof instanceId !== "string") ||
          (country != null && typeof country !== "string") ||
          (keywords != null && (!Array.isArray(keywords) || keywords.some((keyword) => typeof keyword !== "string"))) ||
          (retryResumeId !== undefined && typeof retryResumeId !== "string") ||
          !isKeywordIdMap(associationIds, false) || !isKeywordIdMap(removalIds, true) ||
          (body.selections !== undefined && !selections)) {
        deps.sendApiError(res, 400, "INVALID_REQUEST", "Invalid keyword request payload.");
        return;
      }

      const input = {
        appId: appId ?? DEFAULT_RESEARCH_APP_ID,
        country: normalizeCountry(country),
        instanceId,
        keywords: keywords ?? [],
        associationIds,
        removalIds,
        retryResumeId,
        selections,
      };
      const context = {
        method: req.method, path: req.url?.split("?")[0], appId: input.appId, country: input.country,
      };
      const startedAt = Date.now();
      const keywordCount = selections?.reduce((count, selection) => count + selection.keywords.length, 0) ?? input.keywords.length;
      logger.debug("[aso-dashboard] request", { ...context, keywordCount });

      const result = action
        ? await executeUntilSignIn(res, action, input, execute)
        : await execute(input);
      if (!result) return;
      sendWorkflowResult(res, successStatus, result);
      if (result.ok) logger.debug("[aso-dashboard] response", {
        ...context, status: successStatus, durationMs: Date.now() - startedAt, ...result.data,
      });
    };
  }

  function sendWorkflowResult(
    res: http.ServerResponse, successStatus: number, result: KeywordWorkflowResult<object>,
    scope?: PendingKeywordAction["scope"]
  ) {
    if (!result.ok) {
      const { ok, code, message, ...details } = result;
      deps.sendJson(res, statusForDashboardErrorCode(code), {
        ...details, success: false, errorCode: code, error: message,
      });
      return;
    }
    deps.sendJson(res, successStatus, {
      success: true, data: { ...result.data, ...(scope && { scope }) },
    });
  }

  async function executeUntilSignIn<T extends object>(
    res: http.ServerResponse, action: KeywordAction, input: KeywordWorkflowInput,
    execute: (input: KeywordWorkflowInput, authRecovery: PopularityAuthRecovery) => Promise<KeywordWorkflowResult<T>>
  ) {
    let activeSignIn: DashboardSignIn | undefined;
    let notifySignIn!: (signIn: DashboardSignIn) => void;
    const waitForSignIn = () => new Promise<DashboardSignIn>((resolve) => { notifySignIn = resolve; });
    let nextSignIn = waitForSignIn();
    const observeSignIn = (signIn: DashboardSignIn) => {
      activeSignIn = signIn;
      notifySignIn(signIn);
      nextSignIn = waitForSignIn();
      const clearSignIn = () => {
        if (activeSignIn === signIn) activeSignIn = undefined;
      };
      void signIn.result.then(clearSignIn, clearSignIn);
      return signIn.result;
    };
    const recovery = new PopularityAuthRecovery(
      () => deps.signInWithCredentials(observeSignIn),
      () => {
        const active = deps.activeSignIn();
        return active && observeSignIn(active);
      }
    );
    const result = execute(input, recovery);
    const read = () => activeSignIn ? Promise.resolve(activeSignIn) : Promise.race([nextSignIn, result]);
    const first = await read();
    if ("ok" in first) return first;

    const { appId, instanceId, country } = input;
    const id = randomUUID();
    const scope = input.selections ? undefined : { appId, instanceId, country };
    const pending: PendingKeywordAction = { action, scope, read };
    pendingActions.set(id, pending);
    const markSettled = () => {
      const now = Date.now();
      const completed: string[] = [];
      for (const [actionId, entry] of pendingActions) {
        if (entry.expiresAt === undefined) continue;
        if (entry.expiresAt <= now) pendingActions.delete(actionId);
        else completed.push(actionId);
      }
      if (completed.length >= MAX_COMPLETED_ACTIONS) pendingActions.delete(completed[0]);
      pending.expiresAt = now + COMPLETED_ACTION_TTL_MS;
      pendingActions.delete(id);
      pendingActions.set(id, pending);
    };
    void result.then(markSettled, markSettled);
    sendSignInNeeded(res, id, first.operationId);
  }

  async function captureKeywordEdit(app: AppTarget, country: string, keyword: string, associationId?: string) {
    const [target] = await runDashboardDbTask("readKeywordTargets", [app.appId, country, [keyword]], { app });
    if (associationId !== undefined && associationId !== target.associationId) {
      throw Object.assign(new Error("This keyword was removed or re-added. Reload its page and try again."), {
        code: "KEYWORD_CHANGED",
      });
    }
    return target.associationId === null ? undefined : { country, targets: [target] };
  }

  async function handleApiAsoKeywordsNotesPatch(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: unknown;
      instanceId?: string;
      keyword?: unknown;
      associationId?: string;
      notes?: unknown;
      country?: string;
    }>(req, res);
    if (!body) return;
    const appId = typeof body.appId === "string" ? body.appId.trim() : "";
    const keyword = typeof body.keyword === "string" ? normalizeKeyword(body.keyword) : "";
    const country = normalizeCountry(body.country);
    if (!appId || !keyword || typeof body.notes !== "string") {
      deps.sendApiError(res, 400, "INVALID_REQUEST", "Please provide an appId, keyword, and text notes.");
      return;
    }
    const app = resolveAppTarget(appId, body.instanceId);
    const scope = await captureKeywordEdit(app, country, keyword, body.associationId);
    const updated = scope && await runDashboardDbTask(
      "setAppKeywordNotes", [appId, keyword, body.notes, country], { app, keywords: scope }
    );
    if (!updated) {
      deps.sendApiError(res, 404, "NOT_FOUND", "Keyword association was not found for this app.");
      return;
    }
    deps.sendJson(res, 200, {
      success: true,
      data: { appId, keyword, notes: body.notes },
    });
  }

  async function handleApiAsoKeywordsFavoritePost(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await deps.parseJsonBody<{
      appId?: string;
      instanceId?: string;
      keyword?: string;
      associationId?: string;
      isFavorite?: boolean;
      country?: string;
    }>(req, res);
    if (!body) {
      return;
    }
    const appId = body.appId ?? DEFAULT_RESEARCH_APP_ID;
    const keyword = normalizeKeyword(body.keyword ?? "");
    const country = normalizeCountry(body.country);
    if (!keyword) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide a valid keyword."
      );
      return;
    }
    if (typeof body.isFavorite !== "boolean") {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide a valid favorite status."
      );
      return;
    }

    const app = resolveAppTarget(appId, body.instanceId);
    const scope = await captureKeywordEdit(app, country, keyword, body.associationId);
    const updated = scope && await runDashboardDbTask(
      "setAppKeywordFavorite", [appId, keyword, body.isFavorite, country], { app, keywords: scope }
    );
    if (!updated) {
      deps.sendApiError(res, 404, "NOT_FOUND", "Keyword association was not found for this app.");
      return;
    }
    deps.sendJson(res, 200, {
      success: true,
      data: { appId, keyword, isFavorite: body.isFavorite },
    });
  }

  function handleApiAsoKeywordHistoryGet(
    res: http.ServerResponse,
    query: Record<string, string>
  ): void {
    const appId = query.appId?.trim() ?? "";
    const normalizedKeyword = normalizeKeyword(query.keyword ?? "");
    const country = normalizeCountry(query.country);
    if (!appId || !normalizedKeyword) {
      deps.sendApiError(
        res,
        400,
        "INVALID_REQUEST",
        "Please provide appId and keyword."
      );
      return;
    }

    const points = listAppKeywordPositionHistory(appId, normalizedKeyword, country)
      .map((row) => ({
        capturedAt: row.capturedAt,
        position: row.position,
      }))
      .filter((row): row is { capturedAt: string; position: number } =>
        typeof row.position === "number"
      );

    deps.sendJson(res, 200, {
      success: true,
      data: {
        appId,
        keyword: normalizedKeyword,
        points,
      },
    });
  }

  async function handleApiAsoKeywordsGet(
    res: http.ServerResponse,
    query: Record<string, string>
  ): Promise<void> {
    const country = normalizeCountry(query.country);
    const appId = query.appId?.trim() ?? "";
    if (appId !== "") {
      if (res.destroyed) return;
      const controller = new AbortController();
      const onClose = () => controller.abort();
      res.once("close", onClose);
      try {
        const hasPendingAdd = workflows.hasPendingAdd(appId, country, query.instanceId);
        const body = await runDashboardDbTask("keywordPage", [country, appId, query, hasPendingAdd], {
          signal: controller.signal,
          app: query.instanceId === undefined ? undefined : { appId, instanceId: query.instanceId },
        });
        if (!res.destroyed) sendJsonBody(res, 200, body);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        res.off("close", onClose);
      }
      return;
    }

    deps.sendApiError(
      res,
      400,
      "INVALID_REQUEST",
      "Please provide a valid appId."
    );
  }

  return {
    handleApiAsoKeywordsPost: keywordWorkflowHandler(workflows.add, 201, "add"),
    handleApiAsoKeywordsDelete: keywordWorkflowHandler(workflows.remove),
    handleApiAsoKeywordsFavoritePost,
    handleApiAsoKeywordsNotesPatch,
    handleApiAsoKeywordsForceRefreshPost: keywordWorkflowHandler(workflows.forceRefresh, 200, "force-refresh"),
    handleApiAsoKeywordsRetryFailedPost: keywordWorkflowHandler(workflows.retryFailed, 200, "retry"),
    handleApiAsoKeywordHistoryGet,
    handleApiAsoKeywordsGet,
  };
}
