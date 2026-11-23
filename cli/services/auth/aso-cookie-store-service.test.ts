import fs from "fs";
import path from "path";
import os from "os";
import {
  AsoCookieStoreService,
  type StoredCookie,
} from "./aso-cookie-store-service";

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

  it("publishes a complete session when two writes overlap", async () => {
    const cookie: StoredCookie = {
      name: "session",
      value: "first",
      domain: "app-ads.apple.com",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
    };
    const sessions = [[cookie], [{ ...cookie, value: "second" }]];

    await Promise.all(sessions.map((session) => service.saveCookies(session)));

    expect(sessions).toContainEqual(await service.loadCookies());
    expect(fs.readdirSync(path.join(tempHome, ".aso"))).toEqual([
      "aso-cookies.json",
    ]);
  });
});
