import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppKeywords } from "../db/app-keywords";
import { listKeywordFailuresForApp } from "../db/aso-keyword-failures";
import { closeDbForTests, getDb } from "../db/store";
import { keywordPipelineService } from "../services/keywords/keyword-pipeline-service";
import { keywordWriteRepository } from "../services/keywords/keyword-write-repository";
import { runDashboardDbTask, withDashboardDbWrites } from "./dashboard-db";
import { executeDashboardDbTask, type DashboardDbRequest } from "./dashboard-db-tasks";
import { readKeywordPage } from "./keyword-page";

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
      const result = executeDashboardDbTask(request.name, request.args);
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
