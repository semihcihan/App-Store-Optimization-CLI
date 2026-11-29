import fs from "fs";
import path from "path";
import os from "os";
import {
  AsoCookieStoreService,
  type StoredCookie,
} from "./aso-cookie-store-service";

const sessionCookie: StoredCookie = {
  name: "session",
  value: "original",
  domain: "app-ads.apple.com",
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
};

describe("AsoCookieStoreService", () => {
  let tempHome: string;
  let service: AsoCookieStoreService;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "aso-cookie-test-"));
    jest.spyOn(os, "homedir").mockReturnValue(tempHome);
    service = new AsoCookieStoreService();
  });

  afterEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it("prunes expired cookies on save and load", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cookies: StoredCookie[] = [
      {
        name: "valid",
        value: "1",
        domain: "app-ads.apple.com",
        path: "/",
        expires: now + 3600,
        httpOnly: true,
        secure: true,
      },
      {
        name: "expired",
        value: "2",
        domain: "app-ads.apple.com",
        path: "/",
        expires: now - 3600,
        httpOnly: true,
        secure: true,
      },
    ];

    await service.saveCookies(cookies);
    const loaded = await service.loadCookies();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].name).toBe("valid");
  });

  it("clears an absent store and reports a failed unlink without losing the session", async () => {
    await expect(service.clearCookies()).resolves.toBeUndefined();
    await service.saveCookies([sessionCookie]);
    const denied = Object.assign(new Error("unlink failed"), { code: "EACCES" });
    jest.spyOn(fs.promises, "unlink").mockRejectedValueOnce(denied);

    await expect(service.clearCookies()).rejects.toBe(denied);
    expect(await service.loadCookies()).toEqual([sessionCookie]);
    await expect(service.clearCookies()).resolves.toBeUndefined();
    await expect(service.clearCookies()).resolves.toBeUndefined();
    expect(await service.loadCookies()).toEqual([]);
  });

  it("publishes a complete session when two writes overlap", async () => {
    const sessions = [[sessionCookie], [{ ...sessionCookie, value: "second" }]];

    await Promise.all(sessions.map((session) => service.saveCookies(session)));

    expect(sessions).toContainEqual(await service.loadCookies());
    expect(fs.readdirSync(path.join(tempHome, ".aso")).sort()).toEqual([
      "aso-cookies.json",
      "aso-cookies.json.lock",
    ]);
  });

  it("renews a legacy cookie file and versions identical sign-ins separately", async () => {
    const dir = path.join(tempHome, ".aso");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "aso-cookies.json"), JSON.stringify({
      cookies: [sessionCookie],
      updatedAt: new Date().toISOString(),
    }));
    const legacy = await service.loadSession();
    expect(legacy?.cookies).toEqual([sessionCookie]);
    await expect(service.saveCookiesIfCurrent([sessionCookie], legacy!.version)).resolves.toBe(true);

    const renewed = await service.loadSession();
    const cliStore = new AsoCookieStoreService();
    jest.spyOn(Date.prototype, "toISOString").mockReturnValue(new Date().toISOString());
    await cliStore.saveCookies([sessionCookie]);
    const signedIn = await cliStore.loadSession();
    await cliStore.saveCookies([sessionCookie]);
    expect((await cliStore.loadSession())?.version).not.toBe(signedIn?.version);
    await expect(service.saveCookiesIfCurrent([], renewed!.version)).resolves.toBe(false);
    expect(await service.loadCookies()).toEqual([sessionCookie]);
  });

  it("allows only one concurrent renewal of the same version", async () => {
    await service.saveCookies([sessionCookie]);
    const original = (await service.loadSession())!;
    const otherStore = new AsoCookieStoreService();
    const sessions = [[{ ...sessionCookie, value: "first" }], [{ ...sessionCookie, value: "second" }]];

    const outcomes = await Promise.all([
      service.saveCookiesIfCurrent(sessions[0], original.version),
      otherStore.saveCookiesIfCurrent(sessions[1], original.version),
    ]);

    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await service.loadCookies()).toEqual(sessions[outcomes.indexOf(true)]);
  });
});
