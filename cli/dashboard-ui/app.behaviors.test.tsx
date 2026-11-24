/** @jest-environment jsdom */

import "@testing-library/jest-dom";
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { App } from "./App";
import { DEFAULT_RESEARCH_APP_ID } from "../shared/aso-research";
import type { PackageUpdateStatus } from "../shared/package-update";

type AppKind = "owned" | "research";
type AppRow = {
  id: string;
  name: string;
  kind?: AppKind;
  [key: string]: unknown;
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function deferredResponse() {
  let finish!: (value: Response) => void;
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

function getKeywordStatus(item: {
  keywordStatus?: string;
  difficultyScore?: number | null;
}): "ok" | "pending" | "failed" {
  if (item.keywordStatus === "failed") return "failed";
  if (item.keywordStatus === "pending") return "pending";
  if (item.keywordStatus === "ok") return "ok";
  return item.difficultyScore == null ? "pending" : "ok";
}

function getCurrentPosition(item: { positions?: unknown[] }, appId: string): number | null {
  const position = (item.positions ?? [])
    .map((value) => value as { appId?: string; currentPosition?: number | null })
    .find((value) => value.appId === appId);
  return position?.currentPosition ?? null;
}

function getPreviousPosition(item: { positions?: unknown[] }, appId: string): number | null {
  const position = (item.positions ?? [])
    .map((value) => value as { appId?: string; previousPosition?: number | null })
    .find((value) => value.appId === appId);
  return position?.previousPosition ?? null;
}

function parseQueryInt(
  value: string | null,
  fallback: number,
  min: number,
  max: number
): number {
  if (value == null || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

function buildKeywordPagedPayloadForQuery(
  allItems: unknown[],
  appId: string,
  query: URLSearchParams
) {
  const scopedItems = allItems.map((item) => item as Record<string, unknown>);
  const page = parseQueryInt(query.get("page"), 1, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = parseQueryInt(query.get("pageSize"), 100, 1, 500);
  const minPopularity = parseQueryInt(query.get("minPopularity"), 0, 0, 100);
  const maxDifficulty = parseQueryInt(query.get("maxDifficulty"), 100, 0, 100);
  const minRank = parseQueryInt(query.get("minRank"), 0, 0, 201);
  const maxRank = parseQueryInt(query.get("maxRank"), 201, 0, 201);
  const normalizedMinRank = Math.min(minRank, maxRank);
  const normalizedMaxRank = Math.max(minRank, maxRank);
  const keywordTerm = (query.get("keyword") ?? "").trim().toLowerCase();
  const brandFilter = query.get("brand") ?? "all";
  const favoriteFilter = query.get("favorite") ?? "all";
  const sortBy = query.get("sortBy") ?? "updatedAt";
  const sortDir = query.get("sortDir") === "asc" ? "asc" : "desc";

  const filtered = scopedItems.filter((item) => {
    const keyword = String(item.keyword ?? "");
    if (keywordTerm !== "" && !keyword.toLowerCase().includes(keywordTerm)) return false;
    const popularity =
      typeof item.popularity === "number" && Number.isFinite(item.popularity)
        ? item.popularity
        : 0;
    if (minPopularity > 0 && popularity <= minPopularity) return false;

    const difficultyScore =
      typeof item.difficultyScore === "number" && Number.isFinite(item.difficultyScore)
        ? item.difficultyScore
        : null;
    if (maxDifficulty < 100 && difficultyScore != null && difficultyScore >= maxDifficulty) {
      return false;
    }

    if (brandFilter === "brand" && item.isBrandKeyword !== true) return false;
    if (brandFilter === "non_brand" && item.isBrandKeyword !== false) return false;
    if (favoriteFilter === "favorite" && item.isFavorite !== true) return false;
    if (favoriteFilter === "non_favorite" && item.isFavorite === true) return false;

    const hasRankFilter = normalizedMinRank > 0 || normalizedMaxRank < 201;
    if (hasRankFilter) {
      const currentPosition = getCurrentPosition(item, appId);
      if (currentPosition == null) return false;
      if (normalizedMinRank > 0 && currentPosition <= normalizedMinRank) return false;
      if (normalizedMaxRank < 201 && currentPosition >= normalizedMaxRank) return false;
    }

    return true;
  });

  filtered.sort((left, right) => {
    const direction = sortDir === "desc" ? -1 : 1;
    const compareNullable = (a: number | null, b: number | null) => {
      if (a == null && b == null) return 0;
      if (a == null) return 1;
      if (b == null) return -1;
      if (a === b) return 0;
      return a > b ? direction : -direction;
    };
    const compareKeywordAsc = () =>
      String(left.keyword ?? "").localeCompare(String(right.keyword ?? ""), undefined, {
        sensitivity: "base",
      });

    let comparison = 0;
    switch (sortBy) {
      case "keyword": {
        const cmp = String(left.keyword ?? "").localeCompare(String(right.keyword ?? ""), undefined, {
          sensitivity: "base",
        });
        comparison = sortDir === "desc" ? -cmp : cmp;
        break;
      }
      case "popularity":
        comparison = compareNullable(
          typeof left.popularity === "number" ? left.popularity : null,
          typeof right.popularity === "number" ? right.popularity : null
        );
        break;
      case "difficulty":
        comparison = compareNullable(
          typeof left.difficultyScore === "number" ? left.difficultyScore : null,
          typeof right.difficultyScore === "number" ? right.difficultyScore : null
        );
        break;
      case "appCount":
        comparison = compareNullable(
          typeof left.appCount === "number" ? left.appCount : null,
          typeof right.appCount === "number" ? right.appCount : null
        );
        break;
      case "rank":
        comparison = compareNullable(
          getCurrentPosition(left, appId),
          getCurrentPosition(right, appId)
        );
        break;
      case "change": {
        const leftCurrent = getCurrentPosition(left, appId);
        const rightCurrent = getCurrentPosition(right, appId);
        const leftPrevious = getPreviousPosition(left, appId);
        const rightPrevious = getPreviousPosition(right, appId);
        const leftChange =
          leftCurrent == null ? null : leftCurrent - (leftPrevious ?? leftCurrent);
        const rightChange =
          rightCurrent == null ? null : rightCurrent - (rightPrevious ?? rightCurrent);
        comparison = compareNullable(leftChange, rightChange);
        break;
      }
      case "addedAt":
        comparison = compareNullable(
          typeof left.addedAt === "string"
            ? new Date(left.addedAt).getTime()
            : null,
          typeof right.addedAt === "string"
            ? new Date(right.addedAt).getTime()
            : null
        );
        break;
      case "updatedAt":
      default:
        comparison = compareNullable(
          typeof left.updatedAt === "string"
            ? new Date(left.updatedAt).getTime()
            : null,
          typeof right.updatedAt === "string"
            ? new Date(right.updatedAt).getTime()
            : null
        );
        break;
    }
    if (comparison !== 0) return comparison;
    return compareKeywordAsc();
  });

  const associatedCount = scopedItems.length;
  const failedCount = scopedItems.filter((item) => getKeywordStatus(item) === "failed").length;
  const pendingCount = scopedItems.filter((item) => getKeywordStatus(item) === "pending").length;
  const totalCount = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const normalizedPage = Math.min(page, totalPages);
  const offset = (normalizedPage - 1) * pageSize;
  const items = filtered.slice(offset, offset + pageSize);

  return {
    items,
    page: normalizedPage,
    pageSize,
    totalCount,
    totalPages,
    hasPrevPage: normalizedPage > 1,
    hasNextPage: normalizedPage < totalPages,
    associatedCount,
    failedCount,
    pendingCount,
  };
}

function buildFetchMock(params: {
  apps: AppRow[];
  afterAddApps?: AppRow[];
  keywordsByAppId: Record<string, unknown[]>;
  appDocsById?: Record<string, unknown>;
  topAppsByKeyword?: Record<string, { status: number; body: unknown }>;
  onAddKeywords?: (payload: any) => void;
  onSetFavorite?: (payload: any) => void;
  packageUpdate?: PackageUpdateStatus;
}) {
  let appsCallCount = 0;
  return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (method === "GET" && url === "/api/dashboard/version" && params.packageUpdate) {
      return jsonResponse(200, { success: true, data: params.packageUpdate });
    }

    if (method === "GET" && url === "/api/apps") {
      appsCallCount += 1;
      return jsonResponse(200, {
        success: true,
        data: withAppKinds(
          appsCallCount > 1 && params.afterAddApps ? params.afterAddApps : params.apps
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

    if (method === "GET" && url.startsWith("/api/aso/keywords?")) {
      const query = new URLSearchParams(url.split("?")[1] ?? "");
      const appId = query.get("appId") ?? "";
      return jsonResponse(200, {
        success: true,
        data: buildKeywordPagedPayloadForQuery(
          params.keywordsByAppId[appId] ?? [],
          appId,
          query
        ),
      });
    }

    if (method === "GET" && url === "/api/aso/refresh-status") {
      return jsonResponse(200, {
        success: true,
        data: {
          status: "idle",
          startedAt: null,
          finishedAt: null,
          lastError: null,
          counters: {
            eligibleKeywordCount: 0,
            refreshedKeywordCount: 0,
            failedKeywordCount: 0,
            appListRefreshAttempted: false,
            appListRefreshSucceeded: false,
          },
        },
      });
    }

    if (method === "POST" && url === "/api/aso/keywords") {
      params.onAddKeywords?.(body);
      return jsonResponse(201, {
        success: true,
        data: { cachedCount: 0, pendingCount: 0, failedCount: 0 },
      });
    }

    if (method === "POST" && url === "/api/aso/keywords/favorite") {
      params.onSetFavorite?.(body);
      const appId = String(body?.appId ?? "");
      const keyword = String(body?.keyword ?? "").trim().toLowerCase();
      const nextIsFavorite = body?.isFavorite === true;
      const scoped = params.keywordsByAppId[appId] ?? [];
      for (const item of scoped) {
        const row = item as Record<string, unknown>;
        const rowKeyword = String(row.keyword ?? "").trim().toLowerCase();
        if (rowKeyword === keyword) {
          row.isFavorite = nextIsFavorite;
        }
      }
      return jsonResponse(200, {
        success: true,
        data: {
          appId,
          keyword,
          isFavorite: nextIsFavorite,
        },
      });
    }

    if (method === "GET" && url.startsWith("/api/aso/top-apps?")) {
      const query = new URLSearchParams(url.split("?")[1] ?? "");
      const keyword = decodeURIComponent(query.get("keyword") ?? "");
      const response = params.topAppsByKeyword?.[keyword];
      if (response) {
        return jsonResponse(response.status, response.body);
      }
      return jsonResponse(200, {
        success: true,
        data: {
          keyword,
          appDocs: [],
        },
      });
    }

    if (method === "DELETE" && url === "/api/aso/keywords") {
      return jsonResponse(200, {
        success: true,
        data: { removedCount: 1 },
      });
    }

    if (method === "POST" && url === "/api/aso/keywords/retry-failed") {
      return jsonResponse(200, {
        success: true,
        data: { retriedCount: 1, succeededCount: 1, failedCount: 0 },
      });
    }

    if (method === "POST" && url === "/api/aso/auth/start") {
      return jsonResponse(202, {
        success: true,
        data: {
          status: "in_progress",
          updatedAt: null,
          lastError: null,
          requiresTerminalAction: false,
          canPrompt: true,
        },
      });
    }

    if (method === "GET" && url === "/api/aso/auth/status") {
      return jsonResponse(200, {
        success: true,
        data: {
          status: "idle",
          updatedAt: null,
          lastError: null,
          requiresTerminalAction: false,
          canPrompt: true,
        },
      });
    }

    throw new Error(`Unhandled fetch: ${method} ${url}`);
  });
}

describe("dashboard app behaviors", () => {
  beforeEach(() => {
    setupMatchMediaMock();
    localStorage.clear();
  });

  it.each(["fails", "succeeds"])(
    "keeps the saved app selected when the startup reload %s before the initial read finishes",
    async (reloadOutcome) => {
      localStorage.setItem("aso-dashboard:selected-app-id", "111");
      const research = { id: DEFAULT_RESEARCH_APP_ID, name: "Research" };
      const apps = [research, { id: "111", name: "Owned App" }];
      const initialRead = deferredResponse();
      const reload = deferredResponse();
      const readApps = jest.fn()
        .mockReturnValueOnce(initialRead.response)
        .mockReturnValueOnce(reload.response);
      const fallbackFetch = buildFetchMock({
        apps,
        keywordsByAppId: {
          "111": [{ keyword: "owned-term", popularity: 30, difficultyScore: 20 }],
        },
      });
      global.fetch = (async (input, init) => {
        const url = String(input);
        if (url === "/api/apps") return readApps();
        if (url === "/api/aso/refresh-status") {
          return jsonResponse(200, {
            success: true,
            data: {
              status: "completed",
              finishedAt: "2026-04-13T00:00:00.000Z",
              counters: { eligibleKeywordCount: 0, refreshedKeywordCount: 0, failedKeywordCount: 0 },
            },
          });
        }
        return fallbackFetch(input, init);
      }) satisfies typeof fetch;

      render(<App />);
      await waitFor(() => expect(readApps).toHaveBeenCalledTimes(2));

      await act(async () => {
        reload.finish(reloadOutcome === "fails"
          ? jsonResponse(503, { success: false, error: "Database busy" })
          : jsonResponse(200, { success: true, data: withAppKinds(apps) }));
      });
      if (reloadOutcome === "succeeds") {
        expect(await screen.findByText("owned-term")).toBeInTheDocument();
      }
      await act(async () => {
        const initialApps = reloadOutcome === "fails" ? apps : [research];
        initialRead.finish(jsonResponse(200, { success: true, data: withAppKinds(initialApps) }));
      });

      expect(await screen.findByText("owned-term")).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: /Owned App/, selected: true })).toBeInTheDocument();
    }
  );

  it.each([
    { savedId: "111", first: "Owned App", firstKeyword: "owned-term", next: "Research", nextKeyword: "research-term", succeeds: true },
    { savedId: "removed", first: "Research", firstKeyword: "research-term", next: "Owned App", nextKeyword: "owned-term", succeeds: false },
  ])("opens the cached $first view when the saved app is $savedId", async ({
    savedId, first, firstKeyword, next, nextKeyword, succeeds,
  }) => {
    localStorage.setItem("aso-dashboard:selected-app-id", savedId);
    const metadata = deferredResponse();
    const cachedReload = deferredResponse();
    const owned = { id: "111", name: "Owned App", instanceId: "owned-instance" };
    const fallbackFetch = buildFetchMock({
      apps: [owned, { id: DEFAULT_RESEARCH_APP_ID, name: "Research", instanceId: "research-instance" }],
      keywordsByAppId: {
        [owned.id]: [{ keyword: "owned-term", popularity: 30, difficultyScore: 20 }],
        [DEFAULT_RESEARCH_APP_ID]: [{ keyword: "research-term", popularity: 30, difficultyScore: 20 }],
      },
    });
    let cachedReads = 0;
    const fetchMock = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/apps/metadata") return metadata.response;
      if (url === "/api/apps" && ++cachedReads === 2) return cachedReload.response;
      return fallbackFetch(input, init);
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    expect(await screen.findByText(firstKeyword)).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: new RegExp(first), selected: true })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/apps/metadata", expect.anything());
    fireEvent.click(screen.getByRole("tab", { name: new RegExp(next) }));
    expect(await screen.findByText(nextKeyword)).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Add keywords (comma-separated)")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: `Favorite keyword ${nextKeyword}` }));
    expect(await screen.findByRole("button", { name: `Unfavorite keyword ${nextKeyword}` })).toBeEnabled();

    if (succeeds) {
      fireEvent.change(screen.getByPlaceholderText("Add keywords (comma-separated)"), {
        target: { value: "new keyword" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Add Keywords" }));
      await waitFor(() => expect(cachedReads).toBe(2));
    }

    await act(async () => {
      metadata.finish(succeeds ? jsonResponse(200, {
        success: true,
        data: [{ ...owned, kind: "owned", name: "Hydrated App", lastFetchedAt: "2026-04-13T00:00:00Z" }],
      }) : jsonResponse(503, { success: false, error: "Metadata unavailable" }));
    });

    expect(screen.getByRole("tab", { name: new RegExp(next), selected: true })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: succeeds ? /Hydrated App/ : /Owned App/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Unfavorite keyword ${nextKeyword}` })).toBeEnabled();

    if (succeeds) {
      await act(async () => {
        cachedReload.finish(await fallbackFetch("/api/apps"));
      });
      expect(screen.getByRole("tab", { name: /Hydrated App/ })).toBeInTheDocument();
    }
  });

  it("validates add-keyword input without calling API", async () => {
    let addKeywordCallCount = 0;
    const fetchMock = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [
          {
            keyword: "alpha",
            popularity: 20,
            difficultyScore: 10,
            appCount: 40,
            positions: [],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
        ],
      },
      onAddKeywords: () => {
        addKeywordCallCount += 1;
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    await screen.findByText("alpha");
    const input = screen.getByPlaceholderText("Add keywords (comma-separated)");

    fireEvent.click(screen.getByRole("button", { name: "Add Keywords" }));
    expect(await screen.findByText("Please add at least one keyword.")).toBeInTheDocument();

    const tooManyKeywords = Array.from({ length: 300 }, (_, index) => `kw-${index}`).join(",");
    fireEvent.change(input, { target: { value: tooManyKeywords } });
    fireEvent.click(screen.getByRole("button", { name: "Add Keywords" }));
    expect(
      await screen.findByText("A maximum of 100 keywords is supported per request.")
    ).toBeInTheDocument();
    await waitFor(() => expect(addKeywordCallCount).toBe(0));

    fireEvent.change(input, { target: { value: "alpha, Alpha" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Keywords" }));
    await waitFor(() => expect(addKeywordCallCount).toBe(0));
    expect((input as HTMLInputElement).value).toBe("");
  });

  it("clears add-keywords onboarding highlight after first successful add", async () => {
    let postedPayload: any = null;
    const fetchMock = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      afterAddApps: [
        {
          id: DEFAULT_RESEARCH_APP_ID,
          name: "Research",
          lastKeywordAddedAt: "2026-03-19T09:00:00.000Z",
        },
      ],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
      },
      onAddKeywords: (payload) => {
        postedPayload = payload;
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    const input = await screen.findByPlaceholderText("Add keywords (comma-separated)");
    expect(input).toHaveClass("onboarding-highlight");

    fireEvent.change(input, { target: { value: "new-term" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Keywords" }));

    await waitFor(() =>
      expect(postedPayload).toEqual({
        appId: DEFAULT_RESEARCH_APP_ID,
        keywords: ["new-term"],
        country: "US",
      })
    );
    await waitFor(() => expect(input).not.toHaveClass("onboarding-highlight"));
  });

  it("copies selected keyword from context menu and surfaces copy failures", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const writeText = jest.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "copy-term",
            popularity: 30,
            difficultyScore: 20,
            appCount: 70,
            positions: [{ appId: "111", previousPosition: 5, currentPosition: 4 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
        ],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    const row = (await screen.findByText("copy-term")).closest("tr") as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 25, clientY: 20 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("copy-term"));
    expect(
      await screen.findByText("Copied 1 keyword as comma-separated text.")
    ).toBeInTheDocument();

    writeText.mockRejectedValueOnce(new Error("blocked"));
    fireEvent.contextMenu(row, { clientX: 26, clientY: 21 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy" }));
    expect(await screen.findByText("Failed to copy keywords")).toBeInTheDocument();
  });

  it("copies selected keywords with Cmd/Ctrl+C", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "shortcut-copy",
            popularity: 30,
            difficultyScore: 20,
            appCount: 70,
            positions: [{ appId: "111", previousPosition: 5, currentPosition: 4 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
        ],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    const row = (await screen.findByText("shortcut-copy")).closest("tr") as HTMLElement;
    fireEvent.click(row);
    const setData = jest.fn();
    fireEvent.copy(document, {
      clipboardData: { setData },
    });

    await waitFor(() => expect(setData).toHaveBeenCalledWith("text/plain", "shortcut-copy"));
    expect(
      await screen.findByText("Copied 1 keyword as comma-separated text.")
    ).toBeInTheDocument();
  });

  it.each([false, true])(
    "preserves manual copying in update instructions with selected keywords (clipboard blocked: %s)",
    async (clipboardBlocked) => {
      localStorage.setItem("aso-dashboard:selected-app-id", "111");
      const writeText = jest.fn(async () => {
        if (clipboardBlocked) throw new Error("blocked");
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      const updateCommand = "npm install -g aso-cli@latest";
      global.fetch = buildFetchMock({
        apps: [{ id: "111", name: "Owned App" }],
        keywordsByAppId: {
          "111": [{ keyword: "selected-keyword", popularity: 30, difficultyScore: 20 }],
        },
        packageUpdate: {
          currentVersion: "0.19.0",
          latestVersion: "0.20.0",
          updateAvailable: true,
          updateCommand,
        },
      }) as typeof fetch;

      render(<App />);
      const row = (await screen.findByText("selected-keyword")).closest("tr") as HTMLElement;
      fireEvent.click(row);
      expect(row).toHaveClass("selected");
      fireEvent.click(await screen.findByRole("button", { name: "How to update" }));
      if (clipboardBlocked) {
        fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
        expect(await screen.findByText(/Couldn’t copy/)).toBeVisible();
        expect(writeText).toHaveBeenCalledWith(updateCommand);
      }

      const command = within(screen.getByRole("dialog")).getByText(updateCommand);
      const selection = window.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(command);
      selection.removeAllRanges();
      selection.addRange(range);
      try {
        const setData = jest.fn();
        const copyEvent = createEvent.copy(command, { clipboardData: { setData } });
        fireEvent(command, copyEvent);
        expect(copyEvent.defaultPrevented).toBe(false);
        expect(setData).not.toHaveBeenCalled();
        expect(selection.toString()).toBe(updateCommand);
      } finally {
        selection.removeAllRanges();
      }

      fireEvent.click(screen.getByRole("button", { name: "Close update instructions" }));
      const setData = jest.fn();
      fireEvent.copy(document, { clipboardData: { setData } });
      expect(setData).toHaveBeenCalledWith("text/plain", "selected-keyword");
    }
  );

  it("pastes clipboard text into add-keywords input with Cmd/Ctrl+V outside text fields", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    await screen.findByText("No keywords yet for this app.");
    const getData = jest.fn(() => "alpha, beta");
    fireEvent.paste(document, {
      clipboardData: { getData },
    });

    const input = screen.getByPlaceholderText("Add keywords (comma-separated)") as HTMLInputElement;
    await waitFor(() => expect(getData).toHaveBeenCalledWith("text"));
    await waitFor(() => expect(input.value).toBe("alpha, beta"));
  });

  it("deletes selected keywords with Delete key after confirmation", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "delete-shortcut",
            popularity: 30,
            difficultyScore: 20,
            appCount: 70,
            positions: [{ appId: "111", previousPosition: 5, currentPosition: 4 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
        ],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    const row = (await screen.findByText("delete-shortcut")).closest("tr") as HTMLElement;
    fireEvent.click(row);
    fireEvent.keyDown(document, { key: "Delete" });

    await waitFor(() =>
      expect(confirmSpy).toHaveBeenCalledWith('Delete "delete-shortcut" from Owned App?')
    );
    expect(await screen.findByText("Deleted 1 keyword.")).toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it("applies popularity filter and resets all filters", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "low-pop",
            popularity: 20,
            difficultyScore: 20,
            appCount: 80,
            positions: [{ appId: "111", previousPosition: 12, currentPosition: 10 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
          {
            keyword: "high-pop",
            popularity: 80,
            difficultyScore: 45,
            appCount: 90,
            positions: [{ appId: "111", previousPosition: 20, currentPosition: 14 }],
            updatedAt: "2026-03-12T08:05:00.000Z",
          },
        ],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    await screen.findByText("low-pop");
    await screen.findByText("high-pop");
    fireEvent.click(screen.getByLabelText("Popularity filter"));
    const menu = await screen.findByText("Minimum popularity");
    fireEvent.click(within(menu.closest(".filter-menu-content") as HTMLElement).getByRole("button", { name: "50" }));

    await waitFor(() => {
      expect(screen.queryByText("low-pop")).not.toBeInTheDocument();
      expect(screen.getByText("high-pop")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => {
      expect(screen.getByText("low-pop")).toBeInTheDocument();
      expect(screen.getByText("high-pop")).toBeInTheDocument();
    });
  });

  it.each([
    {
      filter: "Popularity",
      label: "Minimum popularity",
      custom: 37,
      preset: 40,
      replacement: 35,
      customLabel: ">37",
      presetLabel: ">40",
      scores: [37, 39, 75],
    },
    {
      filter: "Difficulty",
      label: "Maximum difficulty",
      custom: 43,
      preset: 40,
      replacement: 45,
      customLabel: "<43",
      presetLabel: "<40",
      scores: [43, 41, 25],
    },
  ])("applies and remembers a custom $filter threshold", async ({
    filter,
    label,
    custom,
    preset,
    replacement,
    customLabel,
    presetLabel,
    scores,
  }) => {
    global.fetch = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: ["at-custom", "between-thresholds", "within-both"].map(
          (keyword, index) => ({
            keyword,
            popularity: filter === "Popularity" ? scores[index] : 75,
            difficultyScore: filter === "Difficulty" ? scores[index] : 25,
          })
        ),
      },
    }) as typeof fetch;

    const { unmount } = render(<App />);
    await screen.findByText("at-custom");

    const getTrigger = () => screen.getByRole("button", { name: `${filter} filter` });
    const openMenu = () => {
      fireEvent.click(getTrigger());
      return within(screen.getByText(label).closest(".filter-menu-content") as HTMLElement);
    };
    const getCustomInput = (menu: ReturnType<typeof within>) =>
      menu.getByRole("spinbutton", { name: `Custom ${label.toLowerCase()}` }) as HTMLInputElement;
    const changeThreshold = (input: HTMLInputElement, value: number) =>
      fireEvent.change(input, { target: { value: String(value) } });
    const submitThreshold = (input: HTMLInputElement, value: number) => {
      changeThreshold(input, value);
      fireEvent.submit(input.form as HTMLFormElement);
    };
    const clickOutside = () => fireEvent.mouseDown(screen.getByLabelText("Keyword search"));

    const menu = openMenu();
    const emptyInput = getCustomInput(menu);
    expect(emptyInput).toHaveAttribute("placeholder", "Custom Value");
    expect(emptyInput).toHaveValue(null);
    fireEvent.click(emptyInput);
    expect(getTrigger()).not.toHaveClass("active");
    expect(
      emptyInput.compareDocumentPosition(menu.getAllByRole("button")[0]) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    submitThreshold(emptyInput, 101);
    submitThreshold(emptyInput, 37.5);
    expect(getTrigger()).toHaveAttribute("aria-expanded", "true");
    submitThreshold(emptyInput, custom);

    expect(getTrigger()).toHaveTextContent(customLabel);
    expect(await screen.findByText("between-thresholds")).toBeInTheDocument();
    expect(screen.queryByText("at-custom")).not.toBeInTheDocument();

    const savedInput = getCustomInput(openMenu());
    expect(savedInput).toHaveValue(custom);
    submitThreshold(savedInput, preset);
    expect(getTrigger()).toHaveTextContent(presetLabel);
    expect(await screen.findByText("within-both")).toBeInTheDocument();
    expect(screen.queryByText("between-thresholds")).not.toBeInTheDocument();

    unmount();
    render(<App />);
    await screen.findByText("within-both");
    expect(getTrigger()).toHaveTextContent(presetLabel);

    expect(getCustomInput(openMenu())).toHaveValue(custom);
    clickOutside();
    expect(getTrigger()).toHaveAttribute("aria-expanded", "false");
    expect(getTrigger()).toHaveTextContent(presetLabel);

    const restoredInput = getCustomInput(openMenu());
    expect(restoredInput).toHaveValue(custom);
    fireEvent.click(restoredInput);
    expect(getTrigger()).toHaveTextContent(customLabel);
    expect(getTrigger()).toHaveAttribute("aria-expanded", "true");
    await screen.findByText("between-thresholds");

    changeThreshold(restoredInput, replacement);
    fireEvent.keyDown(restoredInput, { key: "Escape" });
    expect(getTrigger()).toHaveAttribute("aria-expanded", "false");
    expect(getTrigger()).toHaveTextContent(customLabel);

    const editingInput = getCustomInput(openMenu());
    expect(editingInput).toHaveValue(custom);
    changeThreshold(editingInput, 101);
    clickOutside();
    expect(getTrigger()).toHaveAttribute("aria-expanded", "true");
    expect(getTrigger()).toHaveTextContent(customLabel);

    changeThreshold(editingInput, replacement);
    clickOutside();
    expect(getTrigger()).toHaveAttribute("aria-expanded", "false");
    expect(getTrigger()).toHaveTextContent(filter === "Popularity" ? ">35" : "<45");
    await screen.findByText("at-custom");
    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    expect(getTrigger()).not.toHaveClass("active");
    expect(getCustomInput(openMenu())).toHaveValue(replacement);
  });

  it("applies, persists, and resets brand filter", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "brand-term",
            popularity: 70,
            difficultyScore: 30,
            isBrandKeyword: true,
            appCount: 80,
            positions: [{ appId: "111", previousPosition: 12, currentPosition: 10 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
          {
            keyword: "non-brand-term",
            popularity: 75,
            difficultyScore: 32,
            isBrandKeyword: false,
            appCount: 85,
            positions: [{ appId: "111", previousPosition: 20, currentPosition: 14 }],
            updatedAt: "2026-03-12T08:05:00.000Z",
          },
          {
            keyword: "unknown-term",
            popularity: 60,
            difficultyScore: null,
            isBrandKeyword: null,
            appCount: null,
            positions: [{ appId: "111", previousPosition: null, currentPosition: null }],
            updatedAt: "2026-03-12T08:10:00.000Z",
          },
        ],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    const { unmount } = render(<App />);
    await screen.findByText("brand-term");
    await screen.findByText("non-brand-term");
    await screen.findByText("unknown-term");

    fireEvent.click(screen.getByLabelText("Brand filter"));
    const menu = await screen.findByText("Brand", {
      selector: ".filter-menu-label",
    });
    fireEvent.click(
      within(menu.closest(".filter-menu-content") as HTMLElement).getByRole("button", {
        name: "Brand",
      })
    );

    await waitFor(() => {
      expect(screen.getByText("brand-term")).toBeInTheDocument();
      expect(screen.queryByText("non-brand-term")).not.toBeInTheDocument();
      expect(screen.queryByText("unknown-term")).not.toBeInTheDocument();
    });

    unmount();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("brand-term")).toBeInTheDocument();
      expect(screen.queryByText("non-brand-term")).not.toBeInTheDocument();
      expect(screen.queryByText("unknown-term")).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => {
      expect(screen.getByText("brand-term")).toBeInTheDocument();
      expect(screen.getByText("non-brand-term")).toBeInTheDocument();
      expect(screen.getByText("unknown-term")).toBeInTheDocument();
    });
  });

  it("keeps the new app's rows when an earlier app's favorite save completes", async () => {
    let releaseFavorite!: () => void;
    const favoriteResponseGate = new Promise<void>((resolve) => {
      releaseFavorite = resolve;
    });
    const ownedId = "111";
    const onSetFavorite = jest.fn();
    const keyword = (name: string) => ({
      keyword: name,
      popularity: 65,
      difficultyScore: 25,
      isFavorite: false,
    });
    const baseFetch = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: ownedId, name: "Owned App" },
      ],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [keyword("shared"), keyword("research-only")],
        [ownedId]: [keyword("shared"), keyword("owned-only")],
      },
      onSetFavorite,
    });
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await baseFetch(input, init);
      if (String(input) === "/api/aso/keywords/favorite") {
        await favoriteResponseGate;
      }
      return response;
    }) as typeof fetch;

    render(<App />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Favorite keyword shared" })
    );
    expect(onSetFavorite).toHaveBeenCalledWith({
      appId: DEFAULT_RESEARCH_APP_ID,
      country: "US",
      keyword: "shared",
      isFavorite: true,
    });
    const ownedTab = screen.getByRole("tab", { name: /Owned App/ });
    fireEvent.click(ownedTab);
    const ownedRow = (await screen.findByText("owned-only")).closest("tr");
    expect(screen.getByRole("button", { name: "Favorite keyword shared" })).toBeEnabled();
    fireEvent.click(ownedRow!);

    await act(async () => releaseFavorite());

    expect(ownedTab).toHaveAttribute("aria-selected", "true");
    expect(ownedRow).toHaveClass("selected");
    expect(screen.getByRole("button", { name: "Favorite keyword shared" })).toBeEnabled();
    expect(screen.queryByText("research-only")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Research/ }));
    expect(await screen.findByRole("button", { name: "Unfavorite keyword shared" })).toBeEnabled();
  });

  it("reloads the latest search and page when a save for that app finishes", async () => {
    const baseFetch = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {},
    });
    const save = deferredResponse();
    const reads: Array<[string | null, string | null]> = [];
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/aso/keywords/favorite") return save.response;
      if (url.pathname !== "/api/aso/keywords") return baseFetch(input, init);
      const search = url.searchParams.get("keyword");
      const page = url.searchParams.get("page");
      reads.push([search, page]);
      const keyword = search ? `match-page-${page}` : "before-search";
      return Promise.resolve(jsonResponse(200, {
        success: true,
        data: { items: [{ keyword, difficultyScore: 10 }], page: Number(page), totalPages: 2 },
      }));
    }) as typeof fetch;

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Favorite keyword before-search" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Keyword search" }), {
      target: { value: "match" },
    });
    await screen.findByText("match-page-1");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("match-page-2");
    reads.length = 0;

    await act(async () => save.finish(jsonResponse(200, { success: true })));
    expect(reads).toEqual([["match", "2"]]);
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
    expect(screen.getByText("match-page-2")).toBeInTheDocument();
  });

  it("pages in both directions during an add and keeps repeat submissions disabled", async () => {
    const instanceId = "research-instance";
    const baseFetch = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research", instanceId }],
      keywordsByAppId: {},
    });
    const add = deferredResponse();
    const addRequests = jest.fn((_payload: unknown) => add.response);
    const reads: Array<[string | null, number]> = [];
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== "/api/aso/keywords") return baseFetch(input, init);
      if (init?.method === "POST") {
        return addRequests(JSON.parse(String(init.body)));
      }
      const page = Number(url.searchParams.get("page"));
      reads.push([url.searchParams.get("instanceId"), page]);
      return Promise.resolve(jsonResponse(200, {
        success: true,
        data: { items: [{ keyword: `page-${page}-row`, difficultyScore: 10 }], page, totalPages: 2 },
      }));
    }) as typeof fetch;

    render(<App />);
    const firstRow = await screen.findByText("page-1-row");
    fireEvent.click(firstRow);
    const input = screen.getByPlaceholderText("Add keywords (comma-separated)");
    fireEvent.change(input, { target: { value: "new keyword" } });
    const submit = screen.getByRole("button", { name: "Add Keywords" });
    fireEvent.click(submit);
    expect(screen.getByText("Adding 1 keyword...")).toBeVisible();
    expect(submit).toBeDisabled();

    const next = screen.getByRole("button", { name: "Next" });
    const prev = screen.getByRole("button", { name: "Prev" });
    expect(prev).toBeDisabled();
    expect(next).toBeEnabled();
    fireEvent.click(next);
    const secondRow = await screen.findByText("page-2-row");
    expect(screen.getByText("Page 2 of 2")).toBeVisible();
    expect(secondRow.closest("tr")).not.toHaveClass("selected");
    expect(next).toBeDisabled();
    expect(prev).toBeEnabled();
    fireEvent.click(prev);
    expect((await screen.findByText("page-1-row")).closest("tr")).not.toHaveClass("selected");
    fireEvent.click(next);
    const activeRow = (await screen.findByText("page-2-row")).closest("tr")!;
    fireEvent.click(activeRow);
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(addRequests.mock.calls).toEqual([[{
      appId: DEFAULT_RESEARCH_APP_ID, instanceId, country: "US", keywords: ["new keyword"],
    }]]);

    await act(async () => add.finish(jsonResponse(201, { success: true, data: {} })));
    expect(reads).toEqual([1, 2, 1, 2, 2].map((page) => [instanceId, page]));
    expect(screen.getByText("page-2-row").closest("tr")).toHaveClass("selected");
    expect(submit).toBeEnabled();
  });

  it.each(["Retry", "Add"])(
    "keeps the pending keyword action's progress when %s finishes first",
    async (firstToFinish) => {
      const failedKeyword = "failed keyword";
      const newKeyword = "new keyword";
      const keywords: Array<{ keyword: string; keywordStatus: "failed" | "ok"; difficultyScore: number | null }> = [
        { keyword: failedKeyword, keywordStatus: "failed", difficultyScore: null },
      ];
      const baseFetch = buildFetchMock({
        apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
        keywordsByAppId: { [DEFAULT_RESEARCH_APP_ID]: keywords },
      });
      const add = deferredResponse();
      const retry = deferredResponse();
      const addRequest = jest.fn(() => add.response);
      const retryRequest = jest.fn(() => retry.response);
      global.fetch = (input, init) => {
        if (init?.method === "POST") {
          if (String(input) === "/api/aso/keywords") return addRequest();
          if (String(input) === "/api/aso/keywords/retry-failed") return retryRequest();
        }
        return baseFetch(input, init);
      };

      render(<App />);
      const retryButtonName = /^Refresh(?:ing)? failed keywords/;
      const retryButton = await screen.findByRole("button", { name: retryButtonName });
      const input = screen.getByPlaceholderText("Add keywords (comma-separated)");
      const addButton = screen.getByRole("button", { name: "Add Keywords" });
      const addProgress = "Adding 1 keyword...";
      const retryProgress = "Retrying 1 failed keyword...";
      fireEvent.change(input, { target: { value: newKeyword } });
      fireEvent.click(addButton);
      expect(screen.getByText(addProgress)).toBeVisible();
      fireEvent.click(retryButton);
      expect(addRequest).toHaveBeenCalledTimes(1);
      expect(retryRequest).toHaveBeenCalledTimes(1);

      const finishAdd = () => act(async () => {
        keywords.push({ keyword: newKeyword, keywordStatus: "ok", difficultyScore: 20 });
        add.finish(jsonResponse(201, {
          success: true,
          data: { cachedCount: 1, pendingCount: 0, failedCount: 0 },
        }));
      });
      const finishRetry = () => act(async () => {
        keywords[0] = { keyword: failedKeyword, keywordStatus: "ok", difficultyScore: 30 };
        retry.finish(jsonResponse(200, {
          success: true,
          data: { retriedCount: 1, succeededCount: 1, failedCount: 0 },
        }));
      });

      if (firstToFinish === "Retry") {
        await finishRetry();
        expect(screen.queryByRole("button", { name: retryButtonName })).not.toBeInTheDocument();
        expect(addButton).toBeDisabled();
        fireEvent.click(addButton);
        expect(addRequest).toHaveBeenCalledTimes(1);
        expect(screen.queryByText(addProgress)).toBeVisible();
        await finishAdd();
      } else {
        await finishAdd();
        expect(addButton).toBeEnabled();
        const pendingRetryButton = screen.getByRole("button", { name: retryButtonName });
        expect(pendingRetryButton).toBeDisabled();
        fireEvent.click(pendingRetryButton);
        expect(retryRequest).toHaveBeenCalledTimes(1);
        expect(screen.queryByText(retryProgress)).toBeVisible();
        await finishRetry();
      }

      expect(screen.queryByText(addProgress)).not.toBeInTheDocument();
      expect(screen.queryByText(retryProgress)).not.toBeInTheDocument();
      expect(input).toHaveValue("");
      expect(addButton).toBeEnabled();
      expect(screen.queryByRole("button", { name: retryButtonName })).not.toBeInTheDocument();
      expect(screen.getByText(newKeyword)).toBeVisible();
      expect(screen.getByText("Retried 1 failed keyword: 1 succeeded.")).toBeVisible();
    }
  );

  it("shows page activity and discards a superseded page error", async () => {
    const baseFetch = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {},
    });
    const second = deferredResponse();
    const third = deferredResponse();
    let secondSignal: AbortSignal | null | undefined;
    const pageResponse = (page: number) => jsonResponse(200, {
      success: true,
      data: {
        items: [{ keyword: `page-${page}-row`, difficultyScore: 10 }],
        page, totalPages: 3, totalCount: 201,
      },
    });
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== "/api/aso/keywords") return baseFetch(input, init);
      switch (url.searchParams.get("page")) {
        case "2": secondSignal = init?.signal; return second.response;
        case "3": return third.response;
        default: return Promise.resolve(pageResponse(1));
      }
    }) as typeof fetch;

    render(<App />);
    const firstRow = await screen.findByText("page-1-row");
    fireEvent.click(firstRow);
    const next = screen.getByRole("button", { name: "Next" });
    fireEvent.click(next);
    fireEvent.click(next);
    expect(secondSignal?.aborted).toBe(true);
    const pagination = within(screen.getByLabelText("Keyword pagination"));
    expect(pagination.getByText("Page 1 of 3")).toHaveAttribute("aria-hidden", "true");
    expect(pagination.getByRole("status")).toHaveTextContent("Loading keyword page");
    expect(firstRow.closest("tr")).toHaveClass("selected");

    await act(async () => second.finish(jsonResponse(500, { success: false })));
    expect(screen.queryByText("Failed to load keywords")).not.toBeInTheDocument();
    expect(screen.getByRole("table").closest(".table-card")).toHaveAttribute("aria-busy", "true");
    await act(async () => third.finish(pageResponse(3)));

    expect(pagination.getByText("Page 3 of 3")).toBeVisible();
    expect(pagination.queryByText("Loading keyword page")).not.toBeInTheDocument();
    expect(screen.getByText("page-3-row").closest("tr")).not.toHaveClass("selected");
    expect(firstRow).not.toBeInTheDocument();
  });

  it("ignores an earlier app and an earlier search after the newest search loads", async () => {
    const baseFetch = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }, { id: "111", name: "Owned App" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [{ keyword: "research-row", difficultyScore: 10 }],
        "111": [{ keyword: "middle", difficultyScore: 10 }, { keyword: "latest", difficultyScore: 10 }],
      },
    });
    const olderApp = deferredResponse();
    const olderSearch = deferredResponse();
    const heldSignals: Array<AbortSignal | null | undefined> = [];
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/aso/keywords") {
        if (
          url.searchParams.get("appId") === DEFAULT_RESEARCH_APP_ID &&
          url.searchParams.get("keyword") === "research"
        ) {
          heldSignals.push(init?.signal);
          return olderApp.response;
        }
        if (url.searchParams.get("keyword") === "middle") {
          heldSignals.push(init?.signal);
          return olderSearch.response;
        }
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    render(<App />);
    await screen.findByText("research-row");
    const search = screen.getByRole("textbox", { name: "Keyword search" });
    fireEvent.change(search, { target: { value: "research" } });
    await waitFor(() => expect(heldSignals).toHaveLength(1));
    fireEvent.click(screen.getByRole("tab", { name: /Owned App/ }));
    expect(screen.queryByText("research-row")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "middle" } });
    await waitFor(() => expect(heldSignals).toHaveLength(2));
    fireEvent.change(search, { target: { value: "latest" } });
    await screen.findByText("latest", { selector: ".keyword-cell-label" });
    expect(heldSignals.map((signal) => signal?.aborted)).toEqual([true, true]);
    await act(async () => {
      olderApp.finish(jsonResponse(500, { success: false }));
      olderSearch.finish(jsonResponse(200, {
        success: true,
        data: { items: [{ keyword: "middle", difficultyScore: 10 }], page: 1, totalCount: 9 },
      }));
    });
    expect(screen.getByText("1 keyword")).toBeInTheDocument();
    expect(screen.getByText("latest", { selector: ".keyword-cell-label" })).toBeInTheDocument();
    expect(screen.queryByText("middle")).not.toBeInTheDocument();
    expect(screen.queryByText("Failed to load keywords")).not.toBeInTheDocument();
  });

  it("searches once after typing settles and cancels a pending search when filters reset", async () => {
    const fetchMock = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [
          { keyword: "other row", difficultyScore: 10 },
          { keyword: "final match", difficultyScore: 10 },
        ],
      },
    });
    global.fetch = fetchMock as typeof fetch;
    const keywordReads = () => fetchMock.mock.calls
      .map(([input]) => new URL(String(input), "http://localhost"))
      .filter((url) => url.pathname === "/api/aso/keywords")
      .map((url) => [url.searchParams.get("keyword"), url.searchParams.get("page")]);

    render(<App />);
    const oldRow = await screen.findByText("other row");
    fireEvent.click(oldRow);
    const search = screen.getByRole("textbox", { name: "Keyword search" });

    jest.useFakeTimers();
    try {
      for (const value of ["f", "fi", "fi ", "  FiNaL  "]) {
        fireEvent.change(search, { target: { value } });
        act(() => jest.advanceTimersByTime(200));
      }
      expect(search).toHaveValue("  FiNaL  ");
      expect(keywordReads()).toEqual([[null, "1"]]);
      expect(oldRow.closest("tr")).toHaveClass("selected");

      await act(async () => jest.advanceTimersByTime(100));
      expect(keywordReads()).toEqual([[null, "1"], ["final", "1"]]);
      expect(oldRow).not.toBeInTheDocument();
      expect(screen.getByText("final match").closest("tr")).not.toHaveClass("selected");

      fireEvent.change(search, { target: { value: "discard this" } });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reset filters" })));
      expect(search).toHaveValue("");
      expect(screen.getByText("other row")).toBeInTheDocument();
      await act(async () => jest.advanceTimersByTime(300));
      expect(keywordReads()).toEqual([[null, "1"], ["final", "1"], [null, "1"]]);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    { route: "/api/aso/top-apps", name: "Top Apps", loading: "Loading top apps...", empty: "No app data found for this keyword." },
    { route: "/api/aso/keywords/history", name: "4", loading: "Loading history...", empty: "No position history yet." },
  ])("keeps the latest $route dialog loading until its own response", async ({ route, name, loading, empty }) => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const baseFetch = buildFetchMock({
      apps: [{ id: "111", name: "Owned App" }],
      keywordsByAppId: {
        "111": ["earlier", "later"].map((keyword) => ({
          keyword, difficultyScore: 10,
          positions: [{ appId: "111", previousPosition: 4, currentPosition: 4 }],
        })),
      },
    });
    const earlier = deferredResponse();
    const later = deferredResponse();
    let earlierSignal: AbortSignal | null | undefined;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== route) return baseFetch(input, init);
      if (url.searchParams.get("keyword") === "earlier") {
        earlierSignal = init?.signal;
        return earlier.response;
      }
      return later.response;
    }) as typeof fetch;

    render(<App />);
    const open = async (keyword: string) => {
      const row = (await screen.findByText(keyword)).closest("tr")!;
      fireEvent.click(within(row).getByRole("button", { name }));
    };
    await open("earlier");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await open("later");
    const dialog = screen.getByRole("dialog", { name: /later/ });
    expect(earlierSignal?.aborted).toBe(true);
    await act(async () => earlier.finish(jsonResponse(500, { success: false })));
    expect(within(dialog).getByText(loading)).toBeInTheDocument();

    await act(async () => later.finish(jsonResponse(200, {
      success: true,
      data: { keyword: "later", appDocs: [], points: [] },
    })));
    expect(within(dialog).getByText(empty)).toBeInTheDocument();
  });

  it("keeps a favorite save when a pending-keyword poll returns an older snapshot", async () => {
    const interval = jest.spyOn(window, "setInterval");
    const baseFetch = buildFetchMock({
      apps: [{ id: DEFAULT_RESEARCH_APP_ID, name: "Research" }],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [{ keyword: "pending", difficultyScore: null, isFavorite: false }],
      },
    });
    const stale = deferredResponse();
    let hold = false;
    let pollSignal: AbortSignal | null | undefined;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (hold && String(input).startsWith("/api/aso/keywords?")) {
        hold = false;
        pollSignal = init?.signal;
        return stale.response;
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    try {
      render(<App />);
      const favorite = await screen.findByRole("button", { name: "Favorite keyword pending" });
      const poll = interval.mock.calls.find(([, ms]) => ms === 3000)?.[0];
      if (typeof poll !== "function") throw new Error("Pending-keyword poll did not start");
      hold = true;
      act(() => poll());
      fireEvent.click(favorite);
      await screen.findByRole("button", { name: "Unfavorite keyword pending" });
      expect(pollSignal?.aborted).toBe(true);

      await act(async () => stale.finish(jsonResponse(200, {
        success: true,
        data: { items: [{ keyword: "pending", difficultyScore: null, isFavorite: false }], page: 1 },
      })));
      expect(screen.getByRole("button", { name: "Unfavorite keyword pending" })).toBeEnabled();
    } finally {
      interval.mockRestore();
    }
  });

  it("toggles keyword favorites and filters by favorite status", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    let favoritePayload: any = null;
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "fav-one",
            popularity: 65,
            difficultyScore: 25,
            isFavorite: false,
            appCount: 80,
            positions: [{ appId: "111", previousPosition: 10, currentPosition: 8 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
          {
            keyword: "fav-two",
            popularity: 72,
            difficultyScore: 31,
            isFavorite: true,
            appCount: 84,
            positions: [{ appId: "111", previousPosition: 12, currentPosition: 9 }],
            updatedAt: "2026-03-12T08:05:00.000Z",
          },
          {
            keyword: "not-fav",
            popularity: 75,
            difficultyScore: 33,
            isFavorite: false,
            appCount: 90,
            positions: [{ appId: "111", previousPosition: 16, currentPosition: 14 }],
            updatedAt: "2026-03-12T08:10:00.000Z",
          },
        ],
      },
      onSetFavorite: (payload) => {
        favoritePayload = payload;
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    await screen.findByText("fav-one");
    await screen.findByText("fav-two");
    await screen.findByText("not-fav");

    fireEvent.click(screen.getByRole("button", { name: "Favorite keyword fav-one" }));
    await waitFor(() =>
      expect(favoritePayload).toEqual({
        appId: "111",
        keyword: "fav-one",
        isFavorite: true,
        country: "US",
      })
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Unfavorite keyword fav-one" })
      ).toBeInTheDocument()
    );

    fireEvent.click(screen.getByLabelText("Favorite filter"));
    const menu = await screen.findByText("Favorite", {
      selector: ".filter-menu-label",
    });
    fireEvent.click(
      within(menu.closest(".filter-menu-content") as HTMLElement).getByRole("button", {
        name: "Favorite",
      })
    );

    await waitFor(() => {
      expect(screen.getByText("fav-one")).toBeInTheDocument();
      expect(screen.getByText("fav-two")).toBeInTheDocument();
      expect(screen.queryByText("not-fav")).not.toBeInTheDocument();
    });
  });

  it("keeps numeric filters after remount but clears keyword text search", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "low-pop",
            popularity: 20,
            difficultyScore: 20,
            appCount: 80,
            positions: [{ appId: "111", previousPosition: 12, currentPosition: 10 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
          {
            keyword: "high-pop",
            popularity: 80,
            difficultyScore: 45,
            appCount: 90,
            positions: [{ appId: "111", previousPosition: 20, currentPosition: 14 }],
            updatedAt: "2026-03-12T08:05:00.000Z",
          },
        ],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    const { unmount } = render(<App />);

    await screen.findByText("low-pop");
    await screen.findByText("high-pop");

    fireEvent.click(screen.getByLabelText("Popularity filter"));
    const menu = await screen.findByText("Minimum popularity");
    fireEvent.click(
      within(menu.closest(".filter-menu-content") as HTMLElement).getByRole("button", {
        name: "50",
      })
    );
    fireEvent.change(screen.getByLabelText("Keyword search"), {
      target: { value: "high" },
    });

    await waitFor(() => {
      expect(screen.queryByText("low-pop")).not.toBeInTheDocument();
      expect(screen.getByText("high-pop")).toBeInTheDocument();
      expect(screen.getByLabelText("Keyword search")).toHaveValue("high");
    });

    unmount();
    render(<App />);

    const keywordSearchInput = (await screen.findByLabelText(
      "Keyword search"
    )) as HTMLInputElement;

    await waitFor(() => {
      expect(screen.queryByText("low-pop")).not.toBeInTheDocument();
      expect(screen.getByText("high-pop")).toBeInTheDocument();
      expect(keywordSearchInput.value).toBe("");
    });
  });

  it("renders top-apps empty and error states", async () => {
    localStorage.setItem("aso-dashboard:selected-app-id", "111");
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        "111": [
          {
            keyword: "empty-case",
            popularity: 65,
            difficultyScore: 32,
            appCount: 75,
            positions: [{ appId: "111", previousPosition: 15, currentPosition: 11 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
          {
            keyword: "error-case",
            popularity: 66,
            difficultyScore: 33,
            appCount: 76,
            positions: [{ appId: "111", previousPosition: 16, currentPosition: 12 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
        ],
      },
      topAppsByKeyword: {
        "empty-case": {
          status: 200,
          body: {
            success: true,
            data: { keyword: "empty-case", appDocs: [] },
          },
        },
        "error-case": {
          status: 500,
          body: {
            success: false,
            error: "backend failure",
          },
        },
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    await screen.findByText("empty-case");
    fireEvent.click(screen.getAllByRole("button", { name: "Top Apps" })[0]);
    expect(await screen.findByText("No app data found for this keyword.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getAllByRole("button", { name: "Top Apps" })[1]);
    expect(await screen.findByText("Failed to load top apps")).toBeInTheDocument();
  });

  it("selects owned app when clicking sidebar text content", async () => {
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        { id: "111", name: "Owned App" },
      ],
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [
          {
            keyword: "research-term",
            popularity: 20,
            difficultyScore: 10,
            appCount: 30,
            positions: [],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
        ],
        "111": [
          {
            keyword: "owned-term",
            popularity: 40,
            difficultyScore: 25,
            appCount: 44,
            positions: [{ appId: "111", previousPosition: 6, currentPosition: 5 }],
            updatedAt: "2026-03-12T08:00:00.000Z",
          },
        ],
      },
      appDocsById: {
        "111": { appId: "111", name: "Owned App" },
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    await screen.findByText("research-term");
    fireEvent.click(await screen.findByText("Owned App"));
    expect(await screen.findByText("owned-term")).toBeInTheDocument();
  });

  it("selects owned app via keyboard and copies app id", async () => {
    const writeText = jest.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const fetchMock = buildFetchMock({
      apps: [
        { id: DEFAULT_RESEARCH_APP_ID, name: "Research" },
        {
          id: "111",
          name: "Owned App",
          averageUserRating: 4.5,
          previousAverageUserRating: 4.2,
          userRatingCount: 1200,
          previousUserRatingCount: 1000,
          icon: {
            template: "https://example.com/icon/{w}x{h}.{f}",
          },
        },
      ],
      appDocsById: {
        "111": {
          appId: "111",
          name: "Owned App",
          averageUserRating: 4.5,
          previousAverageUserRating: 4.2,
          userRatingCount: 1200,
          previousUserRatingCount: 1000,
          icon: {
            template: "https://example.com/icon/{w}x{h}.{f}",
          },
        },
      },
      keywordsByAppId: {
        [DEFAULT_RESEARCH_APP_ID]: [],
        "111": [],
      },
    });
    global.fetch = fetchMock as typeof fetch;

    render(<App />);

    const ownedTab = (await screen.findByText("Owned App")).closest("[role='tab']") as HTMLElement;
    fireEvent.keyDown(ownedTab, { key: "Enter" });
    await screen.findByLabelText("Rating summary");

    fireEvent.click(screen.getAllByRole("button", { name: "Copy app ID 111" })[0]);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("111"));
  });
});
