/** @jest-environment jsdom */

import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "./App";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";

type AppKind = "owned" | "research";
type AppRow = { id: string; name: string; kind?: AppKind; instanceId?: string };

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function deferredResponse() {
  let finish!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => { finish = resolve; });
  return { response, finish };
}

function setupMatchMediaMock(): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: jest.fn().mockImplementation(() => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
      dispatchEvent: jest.fn(),
    })),
  });
}

function withAppKinds(apps: AppRow[]): Array<AppRow & { kind: AppKind }> {
  return apps.map((app) => {
    const kind =
      app.kind ??
      (app.id === DEFAULT_RESEARCH_APP_ID || app.id.startsWith("research:")
        ? "research"
        : "owned");
    return {
      ...app,
      kind,
    };
  });
}

function toKeywordPagedPayload(items: unknown[]) {
  const statuses = items.map((item) => {
    const row = item as { keywordStatus?: string; difficultyScore?: number | null };
    if (row.keywordStatus === "failed") return "failed";
    if (row.keywordStatus === "pending") return "pending";
    if (row.keywordStatus === "ok") return "ok";
    return row.difficultyScore == null ? "pending" : "ok";
  });
  return {
    items,
    page: 1,
    pageSize: 100,
    totalCount: items.length,
    totalPages: 1,
    hasPrevPage: false,
    hasNextPage: false,
    associatedCount: items.length,
    failedCount: statuses.filter((status) => status === "failed").length,
    pendingCount: statuses.filter((status) => status === "pending").length,
  };
}

function buildFetchMock(params: {
  initialApps: AppRow[];
  afterAddApps?: AppRow[];
  keywordsByAppId: Record<string, unknown[]>;
  hasPendingAdd?: boolean;
  appDocsById?: Record<string, unknown>;
  topAppsByKeyword?: Record<string, unknown>;
  historyByKeyword?: Record<string, { points: unknown[] }>;
  appSearchByTerm?: Record<string, { appDocs: unknown[] }>;
  dashboardSettings?: {
    includeResearchAppsInKeywordRefresh: boolean;
    refreshMode: "startup" | "manual";
  };
  refreshStatusData?: Record<string, unknown>;
  refreshStatusSequence?: Array<Record<string, unknown>>;
  onGetRefreshStatus?: (callCount: number) => Record<string, unknown>;
  refreshStartData?: Record<string, unknown>;
  refreshStartResponse?: Promise<Response>;
  onPatchDashboardSettings?: (payload: any) => void;
  onPostRefreshStart?: () => void;
  onPostApps?: (payload: any) => void;
  onDeleteApps?: (payload: any) => void;
  onDeleteKeywords?: (payload: any) => void;
  deleteKeywordsResult?: { removedCount: number; skippedCount?: number };
  onRetryFailed?: (payload: any) => void;
  retryFailedResult?: {
    retriedCount: number;
    succeededCount: number;
    failedCount: number;
  };
  onForceRefresh?: (payload: any) => void;
  forceRefreshResult?: {
    succeededCount: number;
    failedCount: number;
    skippedCount?: number;
    searchAdsUnavailable?: boolean;
  };
}) {
  let appsCallCount = 0;
  let dashboardSettings =
    params.dashboardSettings ?? {
      includeResearchAppsInKeywordRefresh: true,
      refreshMode: "startup" as const,
    };
  let refreshStatusCallCount = 0;
  return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (method === "GET" && url === "/api/apps") {
      appsCallCount += 1;
      return jsonResponse(200, {
        success: true,
        data: withAppKinds(
          appsCallCount > 1 && params.afterAddApps
            ? params.afterAddApps
            : params.initialApps
        ),
      });
    }

    if (method === "GET" && url.startsWith("/api/aso/apps?")) {
      const query = new URLSearchParams(url.split("?")[1] ?? "");
      const ids = (query.get("ids") ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      const docs = ids
        .map((id) => params.appDocsById?.[id])
        .filter((value): value is unknown => value !== undefined);
      return jsonResponse(200, { success: true, data: docs });
    }

    if (method === "GET" && url.startsWith("/api/aso/apps/search?")) {
      const query = new URLSearchParams(url.split("?")[1] ?? "");
      const term = decodeURIComponent(query.get("term") ?? "");
      const payload = params.appSearchByTerm?.[term] ?? { appDocs: [] };
      return jsonResponse(200, {
        success: true,
        data: {
          term,
          appDocs: payload.appDocs,
        },
      });
    }

    if (method === "GET" && url.startsWith("/api/aso/keywords?")) {
      const query = new URLSearchParams(url.split("?")[1] ?? "");
      const appId = query.get("appId") ?? "";
      return jsonResponse(200, {
        success: true,
        data: { ...toKeywordPagedPayload(params.keywordsByAppId[appId] ?? []), hasPendingAdd: params.hasPendingAdd },
      });
    }

    if (method === "GET" && url.startsWith("/api/aso/keywords/history?")) {
      const query = new URLSearchParams(url.split("?")[1] ?? "");
      const keyword = decodeURIComponent(query.get("keyword") ?? "");
      const appId = query.get("appId") ?? "";
      return jsonResponse(200, {
        success: true,
        data: {
          appId,
          keyword,
          points: params.historyByKeyword?.[keyword]?.points ?? [],
        },
      });
    }

    if (method === "GET" && url === "/api/aso/refresh-status") {
      const defaultRefreshStatus = {
        status: "idle",
        startedAt: null,
        finishedAt: null,
        lastError: null,
        requiresReauthentication: false,
        counters: {
          eligibleKeywordCount: 0,
          refreshedKeywordCount: 0,
          failedKeywordCount: 0,
          appListRefreshAttempted: false,
          appListRefreshSucceeded: false,
        },
      };
      const data =
        params.onGetRefreshStatus?.(refreshStatusCallCount) ??
        params.refreshStatusSequence?.[
          Math.min(refreshStatusCallCount, params.refreshStatusSequence.length - 1)
        ] ??
        params.refreshStatusData ??
        defaultRefreshStatus;
      refreshStatusCallCount += 1;
      return jsonResponse(200, {
        success: true,
        data,
      });
    }

    if (method === "POST" && url === "/api/aso/refresh/start") {
      params.onPostRefreshStart?.();
      if (params.refreshStartResponse) {
        return params.refreshStartResponse;
      }
      return jsonResponse(202, {
        success: true,
        data:
          params.refreshStartData ??
          {
            status: "running",
            startedAt: "2026-06-13T12:00:00.000Z",
            finishedAt: null,
            lastError: null,
            requiresReauthentication: false,
            counters: {
              eligibleKeywordCount: 1,
              refreshedKeywordCount: 0,
              failedKeywordCount: 0,
            },
          },
      });
    }

    if (method === "GET" && url === "/api/dashboard/settings") {
      return jsonResponse(200, {
        success: true,
        data: dashboardSettings,
      });
    }

    if (method === "PATCH" && url === "/api/dashboard/settings") {
      params.onPatchDashboardSettings?.(body);
      dashboardSettings = {
        ...dashboardSettings,
        ...body,
      };
      return jsonResponse(200, {
        success: true,
        data: dashboardSettings,
      });
    }

    if (method === "POST" && url === "/api/apps") {
      params.onPostApps?.(body);
      return jsonResponse(201, {
        success: true,
        data: {
          id: body.type === "app" ? body.appId : "research:new-research",
          name: body.type === "app" ? "Owned App" : body.name,
        },
      });
    }

    if (method === "DELETE" && url === "/api/apps") {
      params.onDeleteApps?.(body);
      return jsonResponse(200, {
        success: true,
        data: {
          id: body.appId,
          removedKeywordCount: 0,
        },
      });
    }

    if (method === "POST" && url === "/api/aso/top-apps") {
      return jsonResponse(500, { success: false, error: "not used" });
    }

    if (method === "GET" && url.startsWith("/api/aso/top-apps?")) {
      const query = new URLSearchParams(url.split("?")[1] ?? "");
      const keyword = decodeURIComponent(query.get("keyword") ?? "");
      return jsonResponse(200, {
        success: true,
        data: params.topAppsByKeyword?.[keyword] ?? { keyword, appDocs: [] },
      });
    }

    if (method === "DELETE" && url === "/api/aso/keywords") {
      params.onDeleteKeywords?.(body);
      return jsonResponse(200, { success: true, data: params.deleteKeywordsResult ?? { removedCount: 1 } });
    }

    if (method === "POST" && url === "/api/aso/keywords/retry-failed") {
      params.onRetryFailed?.(body);
      return jsonResponse(200, {
        success: true,
        data: params.retryFailedResult ?? {
          retriedCount: 1,
          succeededCount: 1,
          failedCount: 0,
        },
      });
    }

    if (method === "POST" && url === "/api/aso/keywords/force-refresh") {
      params.onForceRefresh?.(body);
      return jsonResponse(200, {
        success: true,
        data: {
          requestedCount: body.keywords.length,
          succeededCount: body.keywords.length,
          failedCount: 0,
          ...params.forceRefreshResult,
        },
      });
    }

    if (method === "POST" && url === "/api/aso/keywords") {
      return jsonResponse(201, {
        success: true,
        data: { cachedCount: 0, pendingCount: 0, failedCount: 0 },
      });
    }

    throw new Error(`Unhandled fetch: ${method} ${url}`);
  });
}

describe("dashboard app interactions", () => {
  beforeEach(() => {
    setupMatchMediaMock();
    localStorage.clear();
  });

  it("adds selected apps from search and sends app payload", async () => {
    let postedPayload: any = null;
    const fetchMock = buildFetchMock({
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      afterAddApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "123", name: "Owned App" },
      ],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
        "123": [],
      },
      appDocsById: {
        "123": { appId: "123", name: "Owned App", averageUserRating: 4.8, userRatingCount: 12 },
      },
      appSearchByTerm: {
        "123": {
          appDocs: [{ appId: "123", name: "Owned App" }],
        },
      },
      onPostApps: (payload) => {
        postedPayload = payload;
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    await screen.findByRole("tab", { name: "Research" });
    expect(
      screen.getByPlaceholderText("Add keywords (comma-separated)")
    ).toHaveClass("onboarding-highlight");
    expect(screen.getByRole("button", { name: "Add app" })).toHaveClass(
      "onboarding-highlight"
    );
    fireEvent.click(screen.getByRole("button", { name: "Add app" }));
    await screen.findByRole("dialog", { name: "Add app" });

    fireEvent.change(
      screen.getByPlaceholderText(
        "Search apps, app IDs, or developer names."
      ),
      {
      target: { value: "123" },
      }
    );
    const appResult = await screen.findByRole("button", { name: /Owned App/i });
    fireEvent.click(appResult);
    fireEvent.click(screen.getByRole("button", { name: "Add Selected (1)" }));

    await waitFor(() => expect(postedPayload).toEqual({ type: "app", appId: "123" }));
    await screen.findByText("Added 1 item.");
    expect(screen.getByText("Owned App")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add app" })).not.toHaveClass(
      "onboarding-highlight"
    );
    expect(
      screen.getByPlaceholderText("Add keywords (comma-separated)")
    ).toHaveClass("onboarding-highlight");
  });

  it.each([false, true])("keeps partial adds and respects an app switch away and back (%s)", async (switchAwayAndBack) => {
    const research = { id: DEFAULT_RESEARCH_APP_ID, name: "Research" };
    const existing = { id: "111", name: "Existing App" };
    const added = { id: "123", name: "New App" };
    const add = deferredResponse();
    const submissions = jest.fn();
    const fallbackFetch = buildFetchMock({
      initialApps: [research, existing],
      afterAddApps: [research, existing, added],
      keywordsByAppId: {
        [research.id]: [{ keyword: "research-row" }],
        [existing.id]: [{ keyword: "existing-row" }],
        [added.id]: [{ keyword: "added-row" }],
      },
      appSearchByTerm: { "123": { appDocs: [{ appId: added.id, name: added.name }] } },
    });
    global.fetch = (async (input, init) => {
      if (String(input) !== "/api/apps" || init?.method !== "POST") return fallbackFetch(input, init);
      const body = JSON.parse(String(init.body));
      submissions(body);
      return body.type === "app" ? add.response : jsonResponse(503, { success: false, error: "Research add failed" });
    }) satisfies typeof fetch;

    render(<App />);
    await screen.findByText("research-row");
    fireEvent.click(screen.getByRole("button", { name: "Add app" }));
    const dialog = screen.getByRole("dialog", { name: "Add app" });
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "123" } });
    fireEvent.click(await within(dialog).findByRole("button", { name: /New App/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Research: 123/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Selected (2)" }));
    await waitFor(() => expect(submissions).toHaveBeenCalledWith({ type: "app", appId: added.id }));

    if (switchAwayAndBack) {
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("tab", { name: /Existing App/ }));
      await screen.findByText("existing-row");
      fireEvent.click(screen.getByRole("tab", { name: "Research" }));
      await screen.findByText("research-row");
    }

    await act(async () => add.finish(jsonResponse(201, { success: true, data: added })));
    await screen.findByText("Added 1 item, 1 failed. Failed to add selected items");
    expect(screen.getByRole("tab", { name: /New App/, selected: !switchAwayAndBack })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Research", selected: switchAwayAndBack })).toBeInTheDocument();
    if (!switchAwayAndBack) {
      expect(within(dialog).getByRole("button", { name: /Research: 123/ })).toHaveAttribute("aria-pressed", "true");
      expect(within(dialog).getByRole("button", { name: "Add Selected (1)" })).toBeEnabled();
    }
  });

  it.each([
    { failureStage: "popularity", difficultyScore: 24, displayedDifficulty: "24" },
    { failureStage: "enrichment", difficultyScore: 24, displayedDifficulty: "24" },
    { failureStage: "order", difficultyScore: 24, displayedDifficulty: "24" },
    { failureStage: "enrichment", difficultyScore: null, displayedDifficulty: "-" },
  ])("retries a failed $failureStage lookup and shows its difficulty as $displayedDifficulty", async ({
    failureStage, difficultyScore, displayedDifficulty,
  }) => {
    let retryBody: any = null;
    const fetchMock = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "failed-term",
            popularity: 55,
            difficultyScore,
            appCount: 90,
            keywordStatus: "failed",
            failureStage,
            positions: [{ appId: "111", previousPosition: 9, currentPosition: 7 }],
            updatedAt: "2026-03-10T10:00:00.000Z",
          },
        ],
      },
      onRetryFailed: (payload) => {
        retryBody = payload;
      },
    });
    global.fetch = fetchMock as typeof fetch;
    localStorage.setItem("aso-dashboard:selected-app-id", "111");

    render(<App />);

    const failedKeywordCell = await screen.findByText("failed-term");
    const failedRow = failedKeywordCell.closest("tr");
    expect(failedRow).not.toBeNull();
    const cells = within(failedRow as HTMLElement).getAllByRole("cell");
    expect(cells[2].textContent).toBe(displayedDifficulty);
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh failed keywords (1)" })
    );

    await waitFor(() =>
      expect(retryBody).toEqual({ appId: "111", country: "US" })
    );
    await screen.findByText(
      "Refreshed 1 keyword."
    );
  });

  it.each([
    {
      retriedCount: 2,
      failedCount: 2,
      banner: "error",
      message: "Couldn’t refresh 2 keywords.",
    },
    {
      retriedCount: 0,
      failedCount: 0,
      banner: "success",
      message: "No keywords needed a retry.",
    },
  ])("shows $banner feedback when $retriedCount keywords were retried and none succeeded", async ({
    retriedCount, failedCount, banner, message,
  }) => {
    const failedKeywords = ["failed-one", "failed-two"].map((keyword) => ({
      keyword,
      popularity: 55,
      difficultyScore: null,
      appCount: 90,
      keywordStatus: "failed",
      positions: [{ appId: "111", previousPosition: null, currentPosition: null }],
      updatedAt: "2026-03-10T10:00:00.000Z",
    }));
    global.fetch = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: { "111": failedKeywords },
      retryFailedResult: {
        retriedCount,
        succeededCount: 0,
        failedCount,
      },
    }) as typeof fetch;
    localStorage.setItem("aso-dashboard:selected-app-id", "111");

    render(<App />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Refresh failed keywords (2)" })
    );

    expect(await screen.findByText(message)).toHaveClass(banner, "visible");
    expect(screen.getByRole("button", { name: "Refresh failed keywords (2)" })).toBeVisible();
  });

  it("shows successful and failed retry counts separately in one visible message", async () => {
    global.fetch = buildFetchMock({
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: ["one", "two"].map((keyword) => ({
          keyword, keywordStatus: "failed", difficultyScore: 24,
        })),
      },
      retryFailedResult: { retriedCount: 2, succeededCount: 1, failedCount: 1 },
    }) as typeof fetch;
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Refresh failed keywords (2)" }));
    const success = await screen.findByText("Refreshed 1 keyword.");
    expect(success).toHaveClass("status-success");
    const banner = success.closest("p")!;
    expect(banner).toHaveClass("visible");
    expect(within(banner).getByText("1 failed.")).toHaveClass("status-error");
  });

  it("hides retry button when there are no failed keywords", async () => {
    const fetchMock = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "healthy-term",
            popularity: 55,
            difficultyScore: 45,
            appCount: 90,
            keywordStatus: "ok",
            positions: [{ appId: "111", previousPosition: 9, currentPosition: 7 }],
            updatedAt: "2026-03-10T10:00:00.000Z",
          },
        ],
      },
    });
    global.fetch = fetchMock as typeof fetch;
    localStorage.setItem("aso-dashboard:selected-app-id", "111");

    render(<App />);

    await screen.findByText("healthy-term");
    expect(
      screen.queryByRole("button", { name: /Refresh failed keywords/i })
    ).toBeNull();
  });

  it("opens position history dialog from rank/change cells", async () => {
    const fetchMock = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "meditation",
            popularity: 60,
            difficultyScore: 40,
            appCount: 88,
            positions: [{ appId: "111", previousPosition: 6, currentPosition: 4 }],
            updatedAt: "2026-03-10T11:00:00.000Z",
          },
        ],
      },
      historyByKeyword: {
        meditation: {
          points: [
            {
              capturedAt: "2026-03-01T11:00:00.000Z",
              position: 9,
            },
            {
              capturedAt: "2026-03-10T11:00:00.000Z",
              position: 4,
            },
          ],
        },
      },
    });
    global.fetch = fetchMock as typeof fetch;
    localStorage.setItem("aso-dashboard:selected-app-id", "111");

    render(<App />);

    const keywordCell = await screen.findByText("meditation");
    const row = keywordCell.closest("tr") as HTMLElement;
    const rankCell = within(row).getAllByRole("cell")[3];
    const rankTrigger = within(rankCell).getByRole("button", { name: "4" });
    fireEvent.click(rankTrigger);

    const dialog = await screen.findByRole("dialog", {
      name: "Position history for meditation",
    });
    expect(await within(dialog).findByText(/Best rank:/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Worst rank:/)).toBeInTheDocument();
  });

  it("cancels detail reads on replacement, app selection, and Escape", async () => {
    const ownedId = "111";
    localStorage.setItem("aso-dashboard:selected-app-id", ownedId);
    const fallbackFetch = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research", instanceId: "research-instance" },
        { id: ownedId, name: "Owned App", instanceId: "owned-instance" },
      ],
      keywordsByAppId: {
        [ownedId]: [{
          keyword: "owned term", difficultyScore: 10,
          positions: [{ appId: ownedId, previousPosition: 5, currentPosition: 4 }],
        }],
        [DEFAULT_RESEARCH_APP_ID]: [{ keyword: "research term", difficultyScore: 10 }],
      },
    });
    const pending = [deferredResponse(), deferredResponse(), deferredResponse()];
    const reads: Array<{ path: string; scope: string | null; signal?: AbortSignal | null }> = [];
    global.fetch = (async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== "/api/aso/top-apps" && url.pathname !== "/api/aso/keywords/history") {
        return fallbackFetch(input, init);
      }
      const request = pending[reads.length];
      reads.push({ path: url.pathname, scope: url.searchParams.get("appId"), signal: init?.signal });
      return request.response;
    }) satisfies typeof fetch;

    render(<App />);
    const row = (await screen.findByText("owned term")).closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: "Top Apps" }));
    expect(screen.getByRole("dialog", { name: "Top apps for owned term" })).toBeVisible();

    fireEvent.click(within(row).getByRole("button", { name: "4" }));
    expect(screen.getByRole("dialog", { name: "Position history for owned term" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Top apps for owned term" })).not.toBeInTheDocument();
    expect(reads[0].signal?.aborted).toBe(true);

    fireEvent.click(screen.getByRole("tab", { name: "Research" }));
    const researchRow = (await screen.findByText("research term")).closest("tr")!;
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(reads[1].signal?.aborted).toBe(true);
    expect(reads.map(({ path, scope }) => [path, scope])).toEqual([
      ["/api/aso/top-apps", null],
      ["/api/aso/keywords/history", ownedId],
    ]);

    fireEvent.click(within(researchRow).getByRole("button", { name: "Top Apps" }));
    expect(screen.getByRole("dialog", { name: "Top apps for research term" })).toBeVisible();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(reads[2].signal?.aborted).toBe(true);
    await act(async () => {
      for (const response of pending) response.finish(jsonResponse(500, { success: false }));
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("dismisses an old context menu when another opens and clears confirmations outside", async () => {
    const ownedId = "111";
    localStorage.setItem("aso-dashboard:selected-app-id", ownedId);
    global.fetch = buildFetchMock({
      initialApps: [{ id: ownedId, name: "Owned App" }],
      keywordsByAppId: { [ownedId]: [{ keyword: "menu term", difficultyScore: 10 }] },
    }) as typeof fetch;
    render(<App />);
    const keyword = (await screen.findByText("menu term")).closest("tr")!;
    const app = screen.getByRole("tab", { name: /Owned App/ });

    fireEvent.contextMenu(app);
    expect(screen.getByRole("menu", { name: "App actions" })).toBeVisible();
    fireEvent.contextMenu(keyword);
    expect(screen.queryByRole("menu", { name: "App actions" })).not.toBeInTheDocument();
    expect(screen.getByRole("menu", { name: "Keyword actions" })).toBeVisible();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.contextMenu(keyword);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(screen.getByRole("dialog", { name: "Delete keywords?" })).toBeVisible();
    fireEvent.mouseDown(screen.getByRole("textbox", { name: "Keyword search" }));
    expect(screen.queryByRole("dialog", { name: "Delete keywords?" })).not.toBeInTheDocument();
  });

  it("opens top apps dialog and supports context delete", async () => {
    let deletedBody: any = null;
    const fetchMock = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "meditation",
            popularity: 60,
            difficultyScore: 40,
            appCount: 88,
            positions: [{ appId: "111", previousPosition: 6, currentPosition: 4 }],
            updatedAt: "2026-03-10T11:00:00.000Z",
          },
        ],
      },
      topAppsByKeyword: {
        meditation: {
          keyword: "meditation",
          appDocs: [
            {
              appId: "app1",
              name: "Calm App",
              subtitle: "Breathe",
              averageUserRating: 4.7,
              userRatingCount: 1500,
              releaseDate: "2020-01-01T00:00:00.000Z",
              currentVersionReleaseDate: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      },
      onDeleteKeywords: (payload) => {
        deletedBody = payload;
      },
    });
    global.fetch = fetchMock as typeof fetch;
    localStorage.setItem("aso-dashboard:selected-app-id", "111");

    render(<App />);

    const keywordCell = await screen.findByText("meditation");
    fireEvent.click(screen.getByRole("button", { name: "Top Apps" }));
    const dialog = await screen.findByRole("dialog", {
      name: 'Top apps for meditation',
    });
    await within(dialog).findByText("Calm App");
    expect(within(dialog).getAllByText("N/A")).toHaveLength(2);
    expect(within(dialog).getByText("DOWNLOADS")).toHaveAttribute(
      "title",
      "Estimated downloads in the last 30 days"
    );
    expect(within(dialog).getByText("REVENUE")).toHaveAttribute(
      "title",
      "Estimated revenue in the last 30 days"
    );
    expect(within(dialog).getAllByText("N/A")[0]).toHaveAttribute(
      "title",
      "Estimated downloads in the last 30 days"
    );
    expect(within(dialog).getAllByText("N/A")[1]).toHaveAttribute(
      "title",
      "Estimated revenue in the last 30 days"
    );

    const appStoreLink = within(dialog).getByRole("link", { name: "Open in App Store" });
    expect(appStoreLink).toHaveAttribute("href", expect.stringContaining("apps.apple.com"));
    expect(appStoreLink).toHaveAttribute("target", "_blank");
    expect(appStoreLink).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(appStoreLink).toHaveAttribute("rel", expect.stringContaining("noreferrer"));

    fireEvent.contextMenu(keywordCell.closest("tr") as HTMLElement, {
      clientX: 50,
      clientY: 50,
    });
    const deleteMenuItem = await screen.findByRole("menuitem", { name: "Delete" });
    expect(deleteMenuItem.closest(".keyword-action-menu")).toHaveStyle({
      left: "50px",
      top: "50px",
    });
    fireEvent.click(deleteMenuItem);

    const confirmDialog = await screen.findByRole("dialog", {
      name: "Delete keywords?",
    });
    expect(confirmDialog).toHaveStyle({
      left: "50px",
      top: "50px",
    });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(deletedBody).toEqual({
        appId: "111",
        keywords: ["meditation"],
        country: "US",
      })
    );
  });

  it("polls until a newly added keyword's saved difficulty is replaced", async () => {
    const interval = jest.spyOn(window, "setInterval");
    const clear = jest.spyOn(window, "clearInterval");
    const row = { keyword: "shared", difficultyScore: 24 };
    const fixture = {
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: { [DEFAULT_RESEARCH_APP_ID]: [row] },
      hasPendingAdd: true,
    };
    global.fetch = buildFetchMock(fixture) as typeof fetch;
    try {
      render(<App />);
      const keyword = await screen.findByText("shared");
      const cells = within(keyword.closest("tr")!).getAllByRole("cell");
      expect(cells[2]).toHaveTextContent("24");
      const index = interval.mock.calls.findIndex(([, ms]) => ms === 3000);
      const poll = interval.mock.calls[index]?.[0];
      if (typeof poll !== "function") throw new Error("Cached-keyword poll did not start");
      fixture.hasPendingAdd = false;
      row.difficultyScore = 31;
      await act(async () => poll());
      expect(cells[2]).toHaveTextContent("31");
      expect(clear).toHaveBeenCalledWith(interval.mock.results[index].value);
    } finally {
      interval.mockRestore();
      clear.mockRestore();
    }
  });

  it("confirms the original association after a keyword poll replaces it", async () => {
    const onDeleteKeywords = jest.fn();
    const interval = jest.spyOn(window, "setInterval");
    const rows = [{
      keyword: "Guided Meditation", normalizedKeyword: "meditation", associationId: "original-row",
      keywordStatus: "pending", difficultyScore: null, notes: "",
    }];
    global.fetch = buildFetchMock({
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research", instanceId: "research-instance" }],
      keywordsByAppId: { [DEFAULT_RESEARCH_APP_ID]: rows },
      onDeleteKeywords,
      deleteKeywordsResult: { removedCount: 0, skippedCount: 1 },
    }) as typeof fetch;
    try {
      render(<App />);

      const keyword = await screen.findByText("Guided Meditation");
      expect(within(keyword.closest("tr")!).getByText("Calculating...")).toBeInTheDocument();
      fireEvent.contextMenu(keyword.closest("tr")!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
      const dialog = await screen.findByRole("dialog", { name: "Delete keywords?" });
      rows[0] = { ...rows[0], associationId: "replacement-row", notes: "Replacement notes" };
      const poll = interval.mock.calls.find(([, ms]) => ms === 3000)?.[0];
      if (typeof poll !== "function") throw new Error("Pending-keyword poll did not start");
      await act(async () => poll());
      expect(screen.getByText("Replacement notes")).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

      await screen.findByText("Skipped 1 keyword because the selection changed.");
      expect(onDeleteKeywords).toHaveBeenCalledWith({
        appId: DEFAULT_RESEARCH_APP_ID,
        instanceId: "research-instance",
        country: "US",
        keywords: ["meditation"],
        associationIds: { meditation: "original-row" },
      });
    } finally {
      interval.mockRestore();
    }
  });

  it("deletes an app from sidebar using right-click action", async () => {
    let deleteAppBody: any = null;
    const fetchMock = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      afterAddApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
        "111": [],
      },
      onDeleteApps: (payload) => {
        deleteAppBody = payload;
      },
    });
    global.fetch = fetchMock as typeof fetch;
    localStorage.setItem("aso-dashboard:selected-app-id", "111");

    render(<App />);

    const appName = await screen.findByText("Owned App");
    fireEvent.contextMenu(appName.closest(".app-item") as HTMLElement, {
      clientX: 72,
      clientY: 90,
    });
    const deleteMenuItem = await screen.findByRole("menuitem", { name: "Delete" });
    expect(deleteMenuItem.closest(".app-action-menu")).toHaveStyle({
      left: "72px",
      top: "90px",
    });
    fireEvent.click(deleteMenuItem);

    const confirmDialog = await screen.findByRole("dialog", {
      name: "Delete app?",
    });
    expect(confirmDialog).toHaveStyle({
      left: "72px",
      top: "90px",
    });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(deleteAppBody).toEqual({ appId: "111" }));
    await screen.findByText('Deleted "Owned App".');
    expect(screen.queryByText("Owned App")).toBeNull();
  });

  it("discards delayed metadata for an app deleted and added again with the same ID", async () => {
    const research: AppRow = { id: DEFAULT_RESEARCH_APP_ID, name: "Research", kind: "research" };
    const owned: AppRow = { id: "111", name: "Original App", instanceId: "original", kind: "owned" };
    const other: AppRow = { id: "222", name: "Other App", instanceId: "other", kind: "owned" };
    const replacement = { ...owned, name: "Replacement App", instanceId: "replacement" };
    const metadata = deferredResponse();
    const metadataRead = jest.fn(() => metadata.response);
    let apps = [research, owned, other];
    const fallbackFetch = buildFetchMock({
      initialApps: apps,
      keywordsByAppId: { [owned.id]: [{ keyword: "owned-keyword" }] },
      appSearchByTerm: { [owned.id]: { appDocs: [{ appId: owned.id, name: replacement.name }] } },
    });
    global.fetch = (async (input, init) => {
      const path = String(input);
      if (path === "/api/apps/metadata") return metadataRead();
      if (path !== "/api/apps") return fallbackFetch(input, init);
      if (init?.method === "DELETE") apps = [research, other];
      if (init?.method === "POST") apps = [research, other, replacement];
      if (init?.method === "GET") return jsonResponse(200, { success: true, data: apps });
      return fallbackFetch(input, init);
    }) satisfies typeof fetch;
    localStorage.setItem("aso-dashboard:selected-app-id", owned.id);
    render(<App />);

    await screen.findByText("owned-keyword");
    expect(metadataRead).toHaveBeenCalledTimes(1);
    fireEvent.contextMenu(screen.getByRole("tab", { name: /Original App/, selected: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const confirmation = screen.getByRole("dialog", { name: "Delete app?" });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Delete" }));
    await screen.findByText('Deleted "Original App".');
    expect(screen.getByRole("tab", { name: "Research", selected: true })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add app" }));
    const dialog = screen.getByRole("dialog", { name: "Add app" });
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: owned.id } });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Replacement App/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Selected (1)" }));
    await screen.findByRole("tab", { name: /Replacement App/, selected: true });

    await act(async () => metadata.finish(jsonResponse(200, {
      success: true,
      data: [{ ...owned, name: "Stale Metadata", lastFetchedAt: "2026-04-13T00:00:00Z" }],
    })));
    expect(screen.getByRole("tab", { name: /Replacement App/, selected: true })).toBeInTheDocument();
    expect(screen.queryByText("Stale Metadata")).not.toBeInTheDocument();
  });

  it.each([
    { outcome: "success", counts: { succeededCount: 3, failedCount: 0 }, message: "Refreshed 3 keywords." },
    { outcome: "failure", counts: { succeededCount: 0, failedCount: 3 }, message: "Couldn’t refresh 3 keywords." },
    {
      outcome: "all skipped",
      counts: { succeededCount: 0, failedCount: 0, skippedCount: 3 },
      message: "Skipped 3 keywords because the selection changed.",
    },
    {
      outcome: "partial success",
      counts: { succeededCount: 1, failedCount: 1, skippedCount: 1 },
      message: "Refreshed 1 keyword. 1 failed. Skipped 1 keyword because the selection changed.",
    },
    {
      outcome: "Search Ads unavailability",
      counts: { succeededCount: 1, failedCount: 2, searchAdsUnavailable: true },
      message: "Refreshed 1 keyword. 2 failed. Apple Search Ads returned HTTP 503. Try again later.",
    },
  ])("force refreshes the selected keywords and reports $outcome", async ({ counts, message }) => {
    const onForceRefresh = jest.fn();
    const fetchMock = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
        "111": [
          {
            keyword: "first term",
            popularity: 50,
            difficultyScore: 40,
            appCount: 100,
          },
          {
            keyword: "second term",
            popularity: 45,
            difficultyScore: 35,
            appCount: 90,
          },
          { keyword: "third term", popularity: 44, difficultyScore: 32, appCount: 80 },
        ],
      },
      onForceRefresh,
      forceRefreshResult: counts,
    });
    global.fetch = fetchMock as typeof fetch;
    localStorage.setItem("aso-dashboard:selected-app-id", "111");

    render(<App />);

    const firstRow = (await screen.findByText("first term")).closest(
      "tr"
    ) as HTMLElement;
    const secondRow = screen.getByText("second term").closest("tr") as HTMLElement;
    const thirdRow = screen.getByText("third term").closest("tr") as HTMLElement;
    fireEvent.click(firstRow);
    fireEvent.click(secondRow, { metaKey: true });
    fireEvent.click(thirdRow, { metaKey: true });
    fireEvent.contextMenu(thirdRow, { clientX: 60, clientY: 60 });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Force Refresh" })
    );

    const banner = await screen.findByText((_, element) =>
      element?.tagName === "P" && element.textContent === message
    );
    expect(banner).toHaveClass("visible");
    if (counts.skippedCount === 3) {
      expect(within(banner).getByText(message)).toHaveClass("status-neutral");
    } else if (counts.failedCount && counts.succeededCount) {
      expect(within(banner).getByText("Refreshed 1 keyword.")).toHaveClass("status-success");
      expect(within(banner).getByText(`${counts.failedCount} failed.`)).toHaveClass("status-error");
      if (counts.skippedCount) expect(within(banner).getByText(/^Skipped/)).toHaveClass("status-neutral");
      if (counts.searchAdsUnavailable) expect(within(banner).getByText(/HTTP 503/)).toHaveClass("status-error");
    } else {
      expect(banner).toHaveClass(counts.failedCount ? "error" : "success");
    }
    expect(onForceRefresh).toHaveBeenCalledWith({
      appId: "111",
      country: "US",
      keywords: ["first term", "second term", "third term"],
    });
  });

  it("queues Force Refresh selections across apps and sign-in and reports their combined result", async () => {
    const baseFetch = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research", instanceId: "research-instance" },
        { id: "research:other", name: "Other App", instanceId: "other-instance" },
      ],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [
          { keyword: "first", associationId: "first-row", popularity: 50, difficultyScore: 40 },
          { keyword: "second", associationId: "second-row", popularity: 52, difficultyScore: 41 },
        ],
        "research:other": [
          { keyword: "other keyword", associationId: "other-row", difficultyScore: 35 },
          { keyword: "later keyword", associationId: "later-row", difficultyScore: 37 },
        ],
      },
    });
    const refreshBodies: unknown[] = [];
    const first = deferredResponse();
    const auth = deferredResponse();
    const resume = deferredResponse();
    const combined = deferredResponse();
    const later = deferredResponse();
    const responses = [first, resume, combined, later];
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/aso/keywords/force-refresh") {
        refreshBodies.push(JSON.parse(String(init?.body)));
        return responses[refreshBodies.length - 1].response;
      }
      if (url === "/api/aso/auth/start") return auth.response;
      return baseFetch(input, init);
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    const openFor = async (keyword: string) => {
      fireEvent.contextMenu(await screen.findByText(keyword), { clientX: 60, clientY: 60 });
      return screen.findByRole("menuitem", { name: "Force Refresh" });
    };

    const progress = "Force refreshing 1 keyword";
    fireEvent.click(await openFor("first"));
    fireEvent.click(await openFor("first"));
    expect(screen.getByText(progress)).toHaveClass("visible");
    fireEvent.click(screen.getByText("second"), { metaKey: true });
    expect(screen.getByText("first").closest("tr")).toHaveClass("selected");
    fireEvent.click(await openFor("second"));
    expect(refreshBodies).toHaveLength(1);
    expect(screen.getByText("Force refreshing 1 keyword · 1 queued")).toHaveClass("visible");

    await act(async () => first.finish(jsonResponse(401, { success: false, errorCode: "AUTH_REQUIRED" })));
    expect(screen.getByText("Checking Apple session for 1 keyword · 1 queued")).toHaveClass("visible");
    const otherApp = screen.getByRole("tab", { name: /Other App/ });
    fireEvent.click(otherApp);
    fireEvent.click(await openFor("other keyword"));
    expect(refreshBodies).toHaveLength(1);
    expect(screen.getByText("Checking Apple session for 1 keyword · 2 queued")).toHaveClass("visible");

    await act(async () => auth.finish(jsonResponse(202, {
      success: true,
      data: { status: "succeeded", canPrompt: true, pendingPrompt: null },
    })));
    const request = {
      appId: DEFAULT_RESEARCH_APP_ID,
      instanceId: "research-instance",
      country: "US",
      keywords: ["first"],
      associationIds: { first: "first-row" },
    };
    expect(refreshBodies).toEqual([request, request]);
    fireEvent.click(await openFor("other keyword"));
    expect(refreshBodies).toHaveLength(2);
    expect(screen.getByText("Force refreshing 1 keyword · 2 queued")).toHaveClass("visible");

    await act(async () => resume.finish(jsonResponse(200, {
      success: true, data: { requestedCount: 1, succeededCount: 1, failedCount: 0 },
    })));
    const otherScope = { appId: "research:other", instanceId: "other-instance", country: "US" };
    expect(refreshBodies).toEqual([request, request, { selections: [
      { ...request, keywords: ["second"], associationIds: { second: "second-row" } },
      { ...otherScope, keywords: ["other keyword"], associationIds: { "other keyword": "other-row" } },
    ] }]);
    expect(screen.getByText("Force refreshing 2 keywords")).toHaveClass("visible");

    fireEvent.click(await openFor("later keyword"));
    expect(refreshBodies).toHaveLength(3);
    expect(screen.getByText("Force refreshing 2 keywords · 1 queued")).toHaveClass("visible");
    await act(async () => combined.finish(jsonResponse(200, {
      success: true, data: { requestedCount: 2, succeededCount: 1, failedCount: 1 },
    })));
    expect(refreshBodies).toHaveLength(4);
    expect(refreshBodies[3]).toEqual({ selections: [{
      ...otherScope, keywords: ["later keyword"], associationIds: { "later keyword": "later-row" },
    }] });
    expect(screen.getByText(progress)).toHaveClass("visible");

    await act(async () => later.finish(jsonResponse(200, {
      success: true, data: { requestedCount: 1, succeededCount: 1, failedCount: 0 },
    })));
    const result = screen.getByText("Refreshed 3 keywords.");
    expect(result).toHaveClass("status-success");
    expect(result.closest("p")).toHaveClass("visible");
    expect(screen.getByText("1 failed.")).toHaveClass("status-error");
    expect(otherApp).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("other keyword")).toBeInTheDocument();
    expect(await openFor("other keyword")).toBeEnabled();
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/aso/auth/start")).toHaveLength(1);
  });

  it("allows Copy and Delete without clearing a pending Force Refresh banner", async () => {
    const writeText = jest.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const rows = [
      { keyword: "refresh term", associationId: "refresh-row", difficultyScore: 40 },
      { keyword: "other term", associationId: "other-row", difficultyScore: 41 },
    ];
    const onDeleteKeywords = jest.fn(() => { rows.splice(1, 1); });
    const baseFetch = buildFetchMock({
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research", instanceId: "research-instance" }],
      keywordsByAppId: { [DEFAULT_RESEARCH_APP_ID]: rows },
      onDeleteKeywords,
    });
    const refresh = deferredResponse();
    global.fetch = (input, init) => String(input) === "/api/aso/keywords/force-refresh"
      ? refresh.response
      : baseFetch(input, init);

    render(<App />);
    fireEvent.contextMenu(await screen.findByText("refresh term"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Force Refresh" }));
    const progress = "Force refreshing 1 keyword";
    expect(screen.getByText(progress)).toHaveClass("visible");

    const otherTerm = screen.getByText("other term");
    fireEvent.contextMenu(otherTerm);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("other term");
    expect(screen.getByText(progress)).toHaveClass("visible");

    fireEvent.contextMenu(otherTerm);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const confirm = screen.getByRole("dialog", { name: "Delete keywords?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(otherTerm).not.toBeInTheDocument());
    expect(onDeleteKeywords).toHaveBeenCalledWith({
      appId: DEFAULT_RESEARCH_APP_ID,
      instanceId: "research-instance",
      country: "US",
      keywords: ["other term"],
      associationIds: { "other term": "other-row" },
    });
    expect(screen.queryByText(progress)).toHaveClass("visible");

    await act(async () => refresh.finish(jsonResponse(200, {
      success: true, data: { requestedCount: 1, succeededCount: 1, failedCount: 0 },
    })));
    expect(screen.getByText("Refreshed 1 keyword.")).toHaveClass("visible");
  });

  it("opens settings and auto-saves refresh settings", async () => {
    const patchCalls: any[] = [];
    const fetchMock = buildFetchMock({
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
      },
      onPatchDashboardSettings: (payload) => {
        patchCalls.push(payload);
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    const researchSwitch = within(dialog).getByRole("switch", {
      name: "Include research apps on keyword refresh",
    });

    expect(researchSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(researchSwitch);

    await waitFor(() =>
      expect(patchCalls).toContainEqual({
        includeResearchAppsInKeywordRefresh: false,
      })
    );
    expect(researchSwitch).toHaveAttribute("aria-checked", "false");

    fireEvent.click(within(dialog).getByRole("button", { name: "Manual only" }));
    await waitFor(() =>
      expect(patchCalls).toContainEqual({ refreshMode: "manual" })
    );
  });

  it("shows refreshed feedback when manual refresh completes immediately", async () => {
    let refreshStartCount = 0;
    const fetchMock = buildFetchMock({
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
      },
      dashboardSettings: {
        includeResearchAppsInKeywordRefresh: true,
        refreshMode: "manual",
      },
      onPostRefreshStart: () => {
        refreshStartCount += 1;
      },
      refreshStartData: {
        status: "completed",
        startedAt: "2026-06-13T12:00:00.000Z",
        finishedAt: "2026-06-13T12:00:00.050Z",
        lastError: null,
        requiresReauthentication: false,
        counters: {
          eligibleKeywordCount: 1,
          refreshedKeywordCount: 1,
          failedKeywordCount: 0,
        },
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Refresh Now" }));

    await waitFor(() => expect(refreshStartCount).toBe(1));
    expect(await screen.findByText("Refreshed.")).toHaveClass("status-success");
    expect(within(dialog).getByText("Refreshed")).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: "Refreshed" })
    ).toBeNull();
  });

  it("shows refreshing as a label while manual refresh start is pending", async () => {
    let resolveRefreshStart!: (response: Response) => void;
    const refreshStartResponse = new Promise<Response>((resolve) => {
      resolveRefreshStart = resolve;
    });
    const fetchMock = buildFetchMock({
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
      },
      dashboardSettings: {
        includeResearchAppsInKeywordRefresh: true,
        refreshMode: "manual",
      },
      refreshStartResponse,
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Refresh Now" }));

    expect(await within(dialog).findByText("Refreshing")).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: /Starting/i })
    ).toBeNull();
    expect(
      await screen.findByText("Refreshing local data in background...")
    ).toBeInTheDocument();

    resolveRefreshStart(
      jsonResponse(202, {
        success: true,
        data: {
          status: "completed",
          startedAt: "2026-06-13T12:00:00.000Z",
          finishedAt: "2026-06-13T12:00:00.050Z",
          lastError: null,
          requiresReauthentication: false,
          counters: {
            eligibleKeywordCount: 1,
            refreshedKeywordCount: 1,
            failedKeywordCount: 0,
          },
        },
      })
    );
    expect(await screen.findByText("Refreshed.")).toBeInTheDocument();
  });

  it("ignores stale terminal refresh snapshots while manual refresh start is pending", async () => {
    let resolveRefreshStart!: (response: Response) => void;
    let manualStartRequested = false;
    const refreshStartResponse = new Promise<Response>((resolve) => {
      resolveRefreshStart = resolve;
    });
    const staleCompletedRefresh = {
      status: "completed",
      startedAt: "2026-06-13T11:00:00.000Z",
      finishedAt: "2026-06-13T11:00:00.050Z",
      lastError: null,
      requiresReauthentication: false,
      counters: {
        eligibleKeywordCount: 5,
        refreshedKeywordCount: 5,
        failedKeywordCount: 0,
      },
    };
    const fetchMock = buildFetchMock({
      initialApps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
      },
      dashboardSettings: {
        includeResearchAppsInKeywordRefresh: true,
        refreshMode: "manual",
      },
      onPostRefreshStart: () => {
        manualStartRequested = true;
      },
      onGetRefreshStatus: () =>
        manualStartRequested
          ? staleCompletedRefresh
          : {
              status: "idle",
              startedAt: null,
              finishedAt: null,
              lastError: null,
              requiresReauthentication: false,
              counters: {
                eligibleKeywordCount: 0,
                refreshedKeywordCount: 0,
                failedKeywordCount: 0,
              },
            },
      refreshStartResponse,
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Refresh Now" }));

    expect(await within(dialog).findByText("Refreshing")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("Refreshed.")).toBeNull();
    expect(within(dialog).queryByText("Refreshed")).toBeNull();
    expect(within(dialog).getByText("Refreshing")).toBeInTheDocument();

    resolveRefreshStart(
      jsonResponse(202, {
        success: true,
        data: {
          status: "failed",
          startedAt: "2026-06-13T12:00:00.000Z",
          finishedAt: "2026-06-13T12:00:00.050Z",
          lastError: "Start failed",
          requiresReauthentication: false,
          counters: {
            eligibleKeywordCount: 0,
            refreshedKeywordCount: 0,
            failedKeywordCount: 0,
          },
        },
      })
    );

    expect(await screen.findByText("Background refresh failed.")).toBeInTheDocument();
    expect(screen.queryByText("Refreshed.")).toBeNull();
  });

  it("collapses and expands the research section", async () => {
    const fetchMock = buildFetchMock({
      initialApps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "research:ideas", name: "Ideas" },
      ],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
        "research:ideas": [],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    await screen.findByRole("tab", { name: "Ideas" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse Research section" }));
    expect(screen.queryByRole("tab", { name: "Ideas" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand Research section" }));
    await screen.findByRole("tab", { name: "Ideas" });
  });
});
