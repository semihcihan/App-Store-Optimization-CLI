import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Database from "better-sqlite3";
import {
  createOwnedAppIfMissing,
  deleteOwnedAppById,
  getOwnedAppById,
  listOwnedAppIdsByKind,
  listOwnedApps,
  upsertOwnedApps,
  updateOwnedAppSnapshots,
} from "./owned-apps";
import { closeDbForTests } from "./store";

const TEST_DB_PATH = path.join(
  os.tmpdir(),
  `aso-owned-apps-${process.pid}-${Date.now()}.sqlite`
);

function cleanDbFiles(): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
}

describe("owned-apps", () => {
  beforeAll(() => {
    process.env.ASO_DB_PATH = TEST_DB_PATH;
  });

  beforeEach(() => {
    closeDbForTests();
    cleanDbFiles();
  });

  afterAll(() => {
    closeDbForTests();
    cleanDbFiles();
    delete process.env.ASO_DB_PATH;
  });

  it("upserts and reads kind-aware owned apps", () => {
    upsertOwnedApps([
      { id: "123", kind: "owned", name: "App 123" },
      { id: "research:ideas", kind: "research", name: "Ideas" },
    ]);

    expect(listOwnedApps().map((row) => ({ id: row.id, kind: row.kind }))).toEqual(
      expect.arrayContaining([
        { id: "123", kind: "owned" },
        { id: "research:ideas", kind: "research" },
      ])
    );
    expect(listOwnedAppIdsByKind("owned")).toEqual(["123"]);
    expect(listOwnedAppIdsByKind("research")).toEqual(["research:ideas"]);
  });

  it("backfills app identities in older databases and assigns a new one on re-add", () => {
    const legacy = new Database(TEST_DB_PATH);
    legacy.exec(`
      CREATE TABLE owned_apps (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, icon_json TEXT);
      INSERT INTO owned_apps VALUES ('123', 'owned', 'Original name', NULL);
    `);
    legacy.close();

    const original = getOwnedAppById("123")!;
    expect(original.instanceId).toMatch(/^[0-9a-f]{32}$/);
    closeDbForTests();
    expect(createOwnedAppIfMissing("123", "US")).toMatchObject({
      name: "Original name",
      instanceId: original.instanceId,
    });
    deleteOwnedAppById("123");
    const replacement = createOwnedAppIfMissing("123", "US");
    expect(replacement.instanceId).toMatch(/^[0-9a-f]{32}$/);
    expect(replacement.instanceId).not.toBe(original.instanceId);
  });

  it("discards old metadata snapshots after deletion or recreation", () => {
    const { instanceId } = createOwnedAppIfMissing("123", "US");
    const staleSnapshot = { id: "123", instanceId, name: "Old name", userRatingCount: 999 };
    deleteOwnedAppById("123");
    updateOwnedAppSnapshots("US", [staleSnapshot]);
    expect(getOwnedAppById("123")).toBeNull();

    const replacement = createOwnedAppIfMissing("123", "US");
    updateOwnedAppSnapshots("US", [staleSnapshot]);
    expect(getOwnedAppById("123")).toEqual(replacement);
  });

  it("tracks previous rating/count and fetched timestamps on snapshot updates", () => {
    upsertOwnedApps([{ id: "123", kind: "owned", name: "App 123" }]);
    const { instanceId } = getOwnedAppById("123")!;

    updateOwnedAppSnapshots("US", [
      {
        id: "123",
        instanceId,
        name: "App 123",
        averageUserRating: 4.2,
        userRatingCount: 100,
        fetchedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    updateOwnedAppSnapshots("US", [
      {
        id: "123",
        instanceId,
        name: "App 123",
        averageUserRating: 4.5,
        userRatingCount: 180,
        fetchedAt: "2026-01-02T00:00:00.000Z",
      },
    ]);

    expect(getOwnedAppById("123")).toEqual(
      expect.objectContaining({
        averageUserRating: 4.5,
        userRatingCount: 180,
        previousAverageUserRating: 4.2,
        previousUserRatingCount: 100,
        lastFetchedAt: "2026-01-02T00:00:00.000Z",
      })
    );
  });

  it("stores ratings per country while keeping owned app identity global", () => {
    upsertOwnedApps([{ id: "123", kind: "owned", name: "App 123" }]);
    const { instanceId } = getOwnedAppById("123")!;

    updateOwnedAppSnapshots("US", [
      {
        id: "123",
        instanceId,
        averageUserRating: 4.6,
        userRatingCount: 210,
        fetchedAt: "2026-01-02T00:00:00.000Z",
      },
    ]);
    updateOwnedAppSnapshots("TR", [
      {
        id: "123",
        instanceId,
        averageUserRating: 4.1,
        userRatingCount: 35,
        fetchedAt: "2026-01-03T00:00:00.000Z",
      },
    ]);

    expect(getOwnedAppById("123", "US")).toEqual(
      expect.objectContaining({
        id: "123",
        name: "App 123",
        averageUserRating: 4.6,
        userRatingCount: 210,
      })
    );
    expect(getOwnedAppById("123", "TR")).toEqual(
      expect.objectContaining({
        id: "123",
        name: "App 123",
        averageUserRating: 4.1,
        userRatingCount: 35,
      })
    );
  });
});
