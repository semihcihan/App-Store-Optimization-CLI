import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppKeywords, listByApp } from "../db/app-keywords";
import { insertAppKeywordPositionHistoryPoints, listAppKeywordPositionHistory } from "../db/app-keyword-position-history";
import { listKeywordFailuresForApp } from "../db/aso-keyword-failures";
import { getKeyword } from "../db/aso-keywords";
import { getMetadataValue } from "../db/metadata";
import { getOwnedAppById, upsertOwnedApps, updateOwnedAppSnapshots } from "../db/owned-apps";
import { closeDbForTests, getDb } from "../db/store";
import { keywordPipelineService } from "../services/keywords/keyword-pipeline-service";
import { keywordWriteRepository } from "../services/keywords/keyword-write-repository";
import { getAppleRetryCooldown, recordAppleRetryAfter } from "../services/runtime/apple-retry-cooldown";
import { runDashboardDbTask, withDashboardDbWrites } from "./dashboard-db";
import { executeDashboardDbTask, type DashboardDbRequest } from "./dashboard-db-tasks";
import { readKeywordPage } from "./keyword-page";
import { resolveAppTarget } from "./app-target";
import { readKeywordTargets } from "./keyword-targets";

const postedWrites: Array<{ worker: EventEmitter; request: DashboardDbRequest }> = [];

jest.mock("node:worker_threads", () => ({
  Worker: class extends EventEmitter {
    postMessage(request: DashboardDbRequest): void {
      postedWrites.push({ worker: this, request });
    }
    ref(): void {}
    unref(): void {}
  },
}));

describe("app-scoped database writes", () => {
  let directory: string;
  const previousPath = process.env.ASO_DB_PATH;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "aso-app-lifetime-"));
    process.env.ASO_DB_PATH = join(directory, "keywords.sqlite");
  });

  afterEach(() => {
    closeDbForTests();
    if (previousPath === undefined) delete process.env.ASO_DB_PATH;
    else process.env.ASO_DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });

  it.each([
    { id: "123", kind: "owned" },
    { id: "research:ideas", kind: "research" },
  ] as const)("rejects old writes to a deleted or replaced $kind app", ({ id, kind }) => {
    upsertOwnedApps([{ id, kind, name: "Original" }]);
    const oldApp = resolveAppTarget(id);
    createAppKeywords(id, ["same"], "US");
    createAppKeywords(id, ["same"], "CA");
    insertAppKeywordPositionHistoryPoints([{ appId: id, keyword: "same", position: 3 }]);
    expect(executeDashboardDbTask("deleteApp", [id], oldApp)).toBe(2);
    expect(listByApp(id, "US")).toEqual([]);
    expect(listByApp(id, "CA")).toEqual([]);
    expect(listAppKeywordPositionHistory(id, "same")).toEqual([]);
    expect(() => executeDashboardDbTask("commitKeywordAdd", [id, { country: "US", targets: [] }], oldApp))
      .toThrow(expect.objectContaining({ code: "APP_CHANGED" }));
    expect(getOwnedAppById(id)).toBeNull();

    upsertOwnedApps([{ id, kind, name: "Replacement" }]);
    createAppKeywords(id, ["same"], "US");
    expect(() => executeDashboardDbTask("setAppKeywordNotes", [id, "same", "Old note", "US"], oldApp))
      .toThrow(expect.objectContaining({ code: "APP_CHANGED" }));
    expect(() => executeDashboardDbTask("upsertPopularityOnly", ["US", [{ keyword: "same", popularity: 42 }]], oldApp))
      .toThrow(expect.objectContaining({ code: "APP_CHANGED" }));
    expect(() => executeDashboardDbTask("deleteApp", [id], oldApp))
      .toThrow(expect.objectContaining({ code: "APP_CHANGED" }));
    expect(listByApp(id, "US")).toMatchObject([{ keyword: "same", notes: "" }]);
    expect(getKeyword("US", "same")).toBeNull();
    expect(getOwnedAppById(id)?.name).toBe("Replacement");
  });

  it("rolls back app and rating deletion if association cleanup fails", () => {
    upsertOwnedApps([{ id: "123", kind: "owned", name: "Original" }]);
    const app = resolveAppTarget("123");
    updateOwnedAppSnapshots("US", [{ id: "123", instanceId: app.instanceId, userRatingCount: 42 }]);
    createAppKeywords("123", ["same"], "US");
    insertAppKeywordPositionHistoryPoints([{ appId: "123", keyword: "same", position: 3 }]);
    getDb().exec(`
      CREATE TRIGGER fail_association_cleanup BEFORE DELETE ON app_keywords
      BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
    `);

    expect(() => executeDashboardDbTask("deleteApp", ["123"], app)).toThrow("fixture failure");
    expect(getOwnedAppById("123")).toMatchObject({ instanceId: app.instanceId, userRatingCount: 42 });
    expect(listByApp("123")).toHaveLength(1);
    expect(listAppKeywordPositionHistory("123", "same")).toHaveLength(1);
  });

  it("protects replacement associations from queued edits and filters stale metric writes", () => {
    const id = "123";
    const country = "US";
    upsertOwnedApps([{ id, kind: "owned", name: "Owned app" }]);
    createAppKeywords(id, ["same", "retained"], country);
    createAppKeywords(id, ["same"], "CA");
    const app = resolveAppTarget(id);
    const targets = executeDashboardDbTask("readKeywordTargets", [id, country, ["same", "retained"]], app);
    const edit = { country, targets: [targets[0]] };
    const oldAssociation = targets[0].associationId!;

    expect(executeDashboardDbTask("commitKeywordRemoval", [id, country, ["same"], { same: oldAssociation }], app))
      .toEqual({ removedCount: 1, acceptedKeywords: ["same"] });
    createAppKeywords(id, ["same"], country);
    expect(() => executeDashboardDbTask("setAppKeywordNotes", [id, "same", "old note", country], app, edit))
      .toThrow(expect.objectContaining({ code: "KEYWORD_CHANGED" }));
    expect(() => executeDashboardDbTask("setAppKeywordFavorite", [id, "same", true, country], app, edit))
      .toThrow(expect.objectContaining({ code: "KEYWORD_CHANGED" }));
    expect(executeDashboardDbTask("commitKeywordRemoval", [id, country, ["same"], { same: oldAssociation }], app))
      .toEqual({ removedCount: 0, acceptedKeywords: [] });

    executeDashboardDbTask("upsertPopularityOnly", [country, [
      { keyword: "same", popularity: 11 }, { keyword: "retained", popularity: 23 },
    ]], app, { country, targets });
    expect(getKeyword(country, "same")).toBeNull();
    expect(getKeyword(country, "retained")?.popularity).toBe(23);
    expect(listByApp(id, country)).toEqual(expect.arrayContaining([
      expect.objectContaining({ keyword: "same", notes: "", isFavorite: false }),
    ]));
    expect(listByApp(id, "CA")).toHaveLength(1);

    const orderExpiresAt = "2000-01-01T00:00:00.000Z";
    keywordWriteRepository.upsertKeywordItems(country, ["same", "retained"].map((keyword) => ({
      keyword,
      popularity: 23,
      difficultyScore: 24,
      minDifficultyScore: 10,
      appCount: 2,
      keywordMatch: "none",
      orderedAppIds: [id],
      orderExpiresAt,
    })));
    executeDashboardDbTask("commitOrderRefresh", [country, ["same", "retained"].map((keyword) => ({
      keyword,
      previousOrderExpiresAt: orderExpiresAt,
      order: { appCount: 3, orderedAppIds: [id], capturedAt: "2026-04-13T00:00:00.000Z" },
    }))], app, { country, targets });
    expect(getKeyword(country, "same")?.appCount).toBe(2);
    expect(getKeyword(country, "retained")?.appCount).toBe(3);
  });

  it("writes combined refresh metrics only while an original selected association still matches", () => {
    const country = "US";
    const selections = [
      { appId: "123", keywords: ["shared", "replaced"] },
      { appId: "456", keywords: ["shared"] },
    ];
    const scopes = selections.map(({ appId, keywords }) => {
      upsertOwnedApps([{ id: appId, kind: "owned", name: "App " + appId }]);
      createAppKeywords(appId, keywords, country);
      return { app: resolveAppTarget(appId), scope: { country, targets: readKeywordTargets(appId, country, keywords) } };
    });
    executeDashboardDbTask("deleteApp", ["123"], scopes[0].app);
    upsertOwnedApps([{ id: "123", kind: "owned", name: "Replacement" }]);
    createAppKeywords("123", ["replaced"], country);

    executeDashboardDbTask("upsertPopularityOnly", [country, [
      { keyword: "shared", popularity: 31 }, { keyword: "replaced", popularity: 44 },
    ]], undefined, undefined, scopes);

    expect(getKeyword(country, "shared")?.popularity).toBe(31);
    expect(getKeyword(country, "replaced")).toBeNull();
  });

  it("clears only order failures when a scoped rank write succeeds", () => {
    const appId = "123";
    const country = "US";
    const keywords = ["ranked", "enriching"];
    upsertOwnedApps([{ id: appId, kind: "owned", name: "Owned app" }]);
    createAppKeywords(appId, keywords, country);
    keywordWriteRepository.persistFailures(country, keywords.map((keyword) => ({
      keyword,
      stage: keyword === "ranked" ? "order" : "enrichment",
      reasonCode: "UNAVAILABLE",
      message: "Apple lookup failed.",
      attempts: 1,
      retryable: true,
    })));
    const app = resolveAppTarget(appId);
    const targets = executeDashboardDbTask("readKeywordTargets", [appId, country, keywords], app);
    const items = keywords.map((keyword) => ({
      keyword,
      popularity: 42,
      difficultyScore: 24,
      minDifficultyScore: 10,
      appCount: 2,
      keywordMatch: "none" as const,
      orderedAppIds: [appId],
    }));

    executeDashboardDbTask("upsertKeywordItems",
      [country, items, { clearOrderFailures: true }], app, { country, targets }
    );
    expect(listKeywordFailuresForApp(appId, country)).toEqual([
      expect.objectContaining({ keyword: "enriching", stage: "enrichment" }),
    ]);
  });
});

it("preserves foreground priority and recovers accepted keywords when the writer fills and times out", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aso-write-queue-"));
  const previousPath = process.env.ASO_DB_PATH;
  process.env.ASO_DB_PATH = join(directory, "keywords.sqlite");
  jest.useFakeTimers();

  try {
    const country = "US";
    const appId = "app-1";
    const pendingItems = [
      { keyword: "pending", popularity: 42 },
      { keyword: "completes", popularity: 42 },
    ];
    const laterItems = [{ keyword: "later", popularity: 42 }];
    const removedItems = [{ keyword: "removed", popularity: 42 }];
    const allItems = [...pendingItems, ...laterItems, ...removedItems];
    upsertOwnedApps([{ id: appId, kind: "owned", name: "Owned app" }]);
    const app = resolveAppTarget(appId);
    keywordWriteRepository.upsertPopularityOnly(country, allItems);
    createAppKeywords(appId, allItems.map(({ keyword }) => keyword), country);
    const targets = executeDashboardDbTask("readKeywordTargets", [appId, country, allItems.map(({ keyword }) => keyword)], app);
    const scope = { country, targets };

    const active = runDashboardDbTask(
      "upsertKeywordItems",
      [country, [{
        keyword: "completes",
        popularity: 42,
        difficultyScore: 20,
        minDifficultyScore: 15,
        appCount: 1,
        keywordMatch: "none",
        orderedAppIds: [appId],
      }]],
      { app, keywords: scope, background: true }
    );
    const backgroundWrites = Array.from({ length: 24 }, (_, index) =>
      runDashboardDbTask("setMetadataValue", ["background", String(index)], { background: true })
    );
    const queueError = await runDashboardDbTask("persistFailures", [country, []], {
      background: true,
    }).catch((error: unknown) => error);
    expect(queueError).toMatchObject({ code: "DASHBOARD_DB_BUSY" });

    const foregroundWrites = Array.from({ length: 8 }, (_, index) =>
      runDashboardDbTask("setMetadataValue", ["foreground", String(index)])
    );
    const finished = Promise.all([
      active,
      ...foregroundWrites,
      ...backgroundWrites,
      ...[[...pendingItems, ...removedItems], laterItems].map((items) =>
        withDashboardDbWrites(true, () =>
          keywordPipelineService.persistBackgroundEnrichmentCrashFailures(country, items, queueError), app, scope
        )
      ),
    ]);
    void finished.catch(() => {});
    await expect(runDashboardDbTask("setMetadataValue", ["foreground", "overflow"]))
      .rejects.toMatchObject({ code: "DASHBOARD_DB_BUSY" });
    expect(readKeywordPage(getDb(), country, appId, {}).data.pendingCount).toBe(4);

    function next() {
      const posted = postedWrites.shift();
      if (!posted) throw new Error("Expected a dispatched SQLite write");
      return posted;
    }

    function complete({ worker, request }: ReturnType<typeof next>) {
      const result = executeDashboardDbTask(request.name, request.args, request.app, request.keywords);
      worker.emit("message", { ok: true, result });
    }

    complete(next());
    for (const [key, count] of [["foreground", 8], ["background", 24]] as const) {
      for (let index = 0; index < count; index++) {
        const posted = next();
        expect(posted.request).toMatchObject({ name: "setMetadataValue", args: [key, String(index)] });
        complete(posted);
      }
    }

    const firstRecovery = next();
    expect(firstRecovery.request).toMatchObject({
      name: "persistPendingEnrichmentFailures",
      args: [country, ["pending", "completes", "removed"].map((keyword) => expect.objectContaining({ keyword }))],
    });
    firstRecovery.worker.emit("message", { ok: false, message: "database is locked", code: "SQLITE_BUSY" });
    const laterRecovery = next();
    expect(laterRecovery.request).toMatchObject({
      name: "persistPendingEnrichmentFailures",
      args: [country, [expect.objectContaining({ keyword: "later" })]],
    });
    complete(laterRecovery);
    expect(postedWrites).toHaveLength(0);

    executeDashboardDbTask("commitKeywordRemoval", [appId, country, ["removed"]], app);
    jest.runOnlyPendingTimers();
    const retry = next();
    expect(retry.request).toEqual(firstRecovery.request);
    complete(retry);
    await finished;

    expect(readKeywordPage(getDb(), country, appId, {}).data).toMatchObject({
      pendingCount: 0,
      failedCount: 2,
      items: expect.arrayContaining([
        expect.objectContaining({ keyword: "completes", keywordStatus: "ok" }),
        expect.objectContaining({ keyword: "pending", keywordStatus: "failed" }),
        expect.objectContaining({ keyword: "later", keywordStatus: "failed" }),
      ]),
    });
    const failures = listKeywordFailuresForApp(appId, country);
    expect(failures.map(({ keyword }) => keyword).sort()).toEqual(["later", "pending"]);
    for (const failure of failures) {
      expect(failure).toMatchObject({ stage: "enrichment", reasonCode: "DASHBOARD_DB_BUSY", retryable: true });
    }
  } finally {
    jest.useRealTimers();
    closeDbForTests();
    if (previousPath === undefined) delete process.env.ASO_DB_PATH;
    else process.env.ASO_DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});

it("enforces Apple Retry-After before a full writer queue can persist it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aso-retry-queue-"));
  jest.replaceProperty(process, "env", { ...process.env, ASO_DB_PATH: join(directory, "test.sqlite") });
  jest.useFakeTimers();

  try {
    const queued = Array.from({ length: 33 }, () => runDashboardDbTask("setMetadataValue", ["fixture", "queued"]));
    await expect(runDashboardDbTask("setMetadataValue", ["fixture", "overflow"]))
      .rejects.toMatchObject({ code: "DASHBOARD_DB_BUSY" });
    const scope = "auth:app-ads.apple.com";
    const metadataKey = `apple-retry-until:${scope}`;
    const cooldown = { statusCode: 429, retryAt: Date.now() + 120_000 };

    const result = withDashboardDbWrites(false, () => recordAppleRetryAfter(scope, 429, { "retry-after": "120" }));
    expect(getAppleRetryCooldown(scope)).toEqual(cooldown);
    await expect(result).resolves.toEqual(cooldown);
    expect(getMetadataValue(metadataKey)).toBeNull();

    for (const _ of queued) {
      const { worker, request } = postedWrites.shift()!;
      expect(request.name).toBe("setMetadataValue");
      worker.emit("message", { ok: true, result: undefined });
    }
    await Promise.all(queued);

    const pending = postedWrites.shift()!;
    expect(pending.request).toMatchObject({ name: "persistAppleRetryCooldown", args: [scope, cooldown] });
    pending.worker.emit("message", { ok: false, message: "database is locked", code: "SQLITE_BUSY" });
    expect(getAppleRetryCooldown(scope)).toEqual(cooldown);
    expect(getMetadataValue(metadataKey)).toBeNull();

    await jest.advanceTimersByTimeAsync(100);
    const retry = postedWrites.shift()!;
    expect(retry.request).toEqual(pending.request);
    const persisted = executeDashboardDbTask(retry.request.name, retry.request.args);
    retry.worker.emit("message", { ok: true, result: persisted });
    expect(getMetadataValue(metadataKey)).toBe(JSON.stringify(cooldown));
    jest.setSystemTime(cooldown.retryAt);
    expect(getAppleRetryCooldown(scope)).toBeNull();
  } finally {
    jest.restoreAllMocks();
    jest.useRealTimers();
    closeDbForTests();
    rmSync(directory, { recursive: true, force: true });
  }
});
