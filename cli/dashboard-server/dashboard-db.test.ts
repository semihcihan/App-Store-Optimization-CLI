import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppKeywords, listByApp } from "../db/app-keywords";
import { insertAppKeywordPositionHistoryPoints, listAppKeywordPositionHistory } from "../db/app-keyword-position-history";
import { listKeywordFailuresForApp } from "../db/aso-keyword-failures";
import { getKeyword } from "../db/aso-keywords";
import { getOwnedAppById, upsertOwnedApps, updateOwnedAppSnapshots } from "../db/owned-apps";
import { closeDbForTests, getDb } from "../db/store";
import { keywordPipelineService } from "../services/keywords/keyword-pipeline-service";
import { keywordWriteRepository } from "../services/keywords/keyword-write-repository";
import { runDashboardDbTask, withDashboardDbWrites } from "./dashboard-db";
import { executeDashboardDbTask, type DashboardDbRequest } from "./dashboard-db-tasks";
import { readKeywordPage } from "./keyword-page";
import { resolveAppTarget } from "./app-target";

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
  });
});

it("records failures for accepted keywords after the saturated write queue drains", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aso-write-queue-"));
  const previousPath = process.env.ASO_DB_PATH;
  process.env.ASO_DB_PATH = join(directory, "keywords.sqlite");

  try {
    const country = "US";
    const appId = "app-1";
    const pendingItems = [
      { keyword: "pending", popularity: 42 },
      { keyword: "completes", popularity: 42 },
    ];
    keywordWriteRepository.upsertPopularityOnly(country, pendingItems);
    createAppKeywords(appId, pendingItems.map(({ keyword }) => keyword), country);

    const foregroundWrites = [
      runDashboardDbTask("upsertKeywordItems", [country, [{
        keyword: "completes",
        popularity: 42,
        difficultyScore: 20,
        minDifficultyScore: 15,
        appCount: 1,
        keywordMatch: "none",
        orderedAppIds: [appId],
      }]]),
      ...Array.from({ length: 32 }, (_, index) =>
        runDashboardDbTask("setMetadataValue", ["queue-fixture", String(index)])
      ),
    ];
    const queueError = await runDashboardDbTask("persistFailures", [country, []], {
      background: true,
    }).catch((error: unknown) => error);
    expect(queueError).toMatchObject({ code: "DASHBOARD_DB_BUSY" });

    const recovery = withDashboardDbWrites(true, () =>
      keywordPipelineService.persistBackgroundEnrichmentCrashFailures(country, pendingItems, queueError)
    );
    // Attach a rejection handler before allowing any worker tasks to finish.
    const finished = Promise.all([...foregroundWrites, recovery]);
    void finished.catch(() => {});
    expect(readKeywordPage(getDb(), country, appId, {}).data.pendingCount).toBe(2);

    for (let write = postedWrites.shift(); write; write = postedWrites.shift()) {
      const { worker, request } = write;
      const result = executeDashboardDbTask(request.name, request.args, request.app, request.keywords);
      worker.emit("message", { ok: true, result });
      await Promise.resolve();
    }
    await finished;

    expect(readKeywordPage(getDb(), country, appId, {}).data).toMatchObject({
      pendingCount: 0,
      failedCount: 1,
      items: expect.arrayContaining([
        expect.objectContaining({ keyword: "completes", keywordStatus: "ok" }),
        expect.objectContaining({ keyword: "pending", keywordStatus: "failed" }),
      ]),
    });
    expect(listKeywordFailuresForApp(appId, country)).toMatchObject([
      { keyword: "pending", stage: "enrichment", reasonCode: "DASHBOARD_DB_BUSY" },
    ]);
  } finally {
    closeDbForTests();
    if (previousPath === undefined) delete process.env.ASO_DB_PATH;
    else process.env.ASO_DB_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});
