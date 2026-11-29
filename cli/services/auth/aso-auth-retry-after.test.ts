import type { AxiosRequestConfig } from "axios";
import { mkdtempSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbForTests } from "../../db/store";
import { logger } from "../../utils/logger";
import { getAppleRetryCooldown } from "../runtime/apple-retry-cooldown";
import { AsoCookieStoreService, asoCookieStoreService } from "./aso-cookie-store-service";
import { asoKeychainService } from "./aso-keychain-service";
import { AsoAuthEngine, AsoAuthService } from "./aso-auth-service";

jest.mock("axios", () => {
  const actual = jest.requireActual<typeof import("axios")>("axios");
  const request = jest.fn();
  return {
    __esModule: true,
    default: {
      ...actual.default,
      create: () => Object.assign(actual.default.create(), { request }),
    },
    request,
  };
});

const request = jest.requireMock("axios").request as jest.Mock<
  Promise<unknown>,
  [AxiosRequestConfig]
>;

describe("Apple auth Retry-After", () => {
  let dbDir: string;

  beforeEach(() => {
    dbDir = mkdtempSync(join(tmpdir(), "aso-auth-retry-test-"));
    jest.replaceProperty(process, "env", {
      ...process.env,
      ASO_AUTH_MODE: "auto",
      ASO_APPLE_WIDGET_KEY: "",
      ASO_DB_PATH: join(dbDir, "test.sqlite"),
    });
    request.mockReset();
    jest.useFakeTimers({ now: Date.UTC(2026, 10, 16) });
    jest.spyOn(asoCookieStoreService, "loadSession").mockResolvedValue(null);
  });

  afterEach(() => {
    closeDbForTests();
    rmSync(dbDir, { recursive: true, force: true });
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    [302, "https://idmsa.apple.com/IDMSWebAuth/signin", true],
    [302, "https://idmsa.apple.com/IDMSWebAuth/error", false],
    [200, undefined, false],
    [503, undefined, false],
  ] as const)("checks for an Apple sign-in redirect (HTTP %i, %s)", async (status, location, required) => {
    jest.spyOn(asoCookieStoreService, "loadCookies").mockResolvedValue([
      {
        name: "session",
        value: "fixture",
        domain: "app-ads.apple.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
      },
    ]);
    const save = jest.spyOn(asoCookieStoreService, "saveCookies");
    request.mockResolvedValue({ status, headers: { location } });

    await expect(new AsoAuthService().isAppAdsSignInRequired()).resolves.toBe(required);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: "get",
      url: "https://app-ads.apple.com/cm/app",
      maxRedirects: 0,
      httpsAgent: false,
      headers: { Cookie: "session=fixture" },
    }));
    expect(save).not.toHaveBeenCalled();
  });

  it("recognizes sign-in after an intermediate App Ads redirect", async () => {
    request
      .mockResolvedValueOnce({ status: 302, headers: { location: "/cm/app/" } })
      .mockResolvedValueOnce({ status: 302, headers: { location: "https://idmsa.apple.com/IDMSWebAuth/signin" } });
    await expect(new AsoAuthService().isAppAdsSignInRequired()).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0].url).toBe("https://app-ads.apple.com/cm/app/");
  });

  it("shares a slow saved-session renewal across concurrent popularity checks", async () => {
    jest.spyOn(asoCookieStoreService, "loadSession").mockResolvedValue({
      version: "original",
      cookies: [
        {
          name: "session",
          value: "original",
          domain: "app-ads.apple.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
        },
      ],
    });
    const save = jest
      .spyOn(asoCookieStoreService, "saveCookiesIfCurrent")
      .mockResolvedValue(true);
    const respondAfter = (ms: number, response: unknown) => () =>
      new Promise((resolve) => setTimeout(() => resolve(response), ms));
    request
      .mockImplementationOnce(respondAfter(1000, { status: 200, headers: {} }))
      .mockImplementationOnce(respondAfter(1000, {
        status: 302,
        headers: { location: "https://app-ads.apple.com/cm/app/" },
      }))
      .mockImplementationOnce(respondAfter(4900, {
        status: 200,
        headers: { "set-cookie": ["session=renewed; Path=/; Secure; HttpOnly"] },
      }));
    const service = new AsoAuthService();
    const url = "https://app-ads.apple.com/cm/api/v2/keywords/popularities";

    const renewal = Promise.all([
      service.refreshSavedAppAdsSession(url, "session=original"),
      service.refreshSavedAppAdsSession(url, "session=original"),
    ]);
    await jest.advanceTimersByTimeAsync(5000);
    expect(save).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1900);
    await expect(renewal).resolves.toEqual(["session=renewed", "session=renewed"]);

    expect(request).toHaveBeenCalledTimes(3);
    for (const [config] of request.mock.calls) {
      expect(config.timeout).toBe(30_000);
      expect(config.signal).toBeUndefined();
      expect(config.httpsAgent).toBeUndefined();
    }
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      [expect.objectContaining({ name: "session", value: "renewed" })],
      "original"
    );
  });

  it.each([
    ["establish-session", "ERR_BAD_RESPONSE", 503],
    ["save-cookies", "EACCES", undefined],
  ] as const)("logs the %s failure without exposing the raw error", async (phase, errorCode, status) => {
    const debug = jest.spyOn(logger, "debug").mockImplementation(() => {});
    jest.spyOn(asoCookieStoreService, "loadSession").mockResolvedValue({
      version: "original",
      cookies: [{
        name: "session",
        value: "private-cookie-fixture",
        domain: "app-ads.apple.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
      }],
    });
    const error = Object.assign(new Error("private-error-fixture"), { code: errorCode });
    if (phase === "establish-session") {
      request.mockRejectedValueOnce(Object.assign(error, {
        isAxiosError: true,
        response: { status, data: "private-response-fixture" },
      }));
    } else {
      request.mockResolvedValue({ status: 200, headers: {} });
      jest.spyOn(asoCookieStoreService, "saveCookiesIfCurrent").mockRejectedValueOnce(error);
    }

    const service = new AsoAuthService();
    await expect(service.refreshSavedAppAdsSession(
      "https://app-ads.apple.com/cm/api/v2/keywords/popularities",
      "session=private-cookie-fixture"
    )).resolves.toBeNull();

    expect(debug).toHaveBeenCalledWith("[aso-auth] Saved session renewal failed", {
      mode: "silent",
      phase,
      durationMs: expect.any(Number),
      errorCode,
      status,
    });
    expect(JSON.stringify(debug.mock.calls)).not.toContain("private-");
  });

  it("keeps a sign-in from another writer when an older session renewal finishes later", async () => {
    jest.spyOn(os, "homedir").mockReturnValue(dbDir);
    const dashboardStore = new AsoCookieStoreService();
    const cliStore = new AsoCookieStoreService();
    await dashboardStore.saveCookies([
      {
        name: "session",
        value: "original",
        domain: "app-ads.apple.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
      },
    ]);
    jest.spyOn(asoKeychainService, "loadCredentials").mockResolvedValue({
      appleId: "user@example.com",
      password: "fixture",
    });
    jest.spyOn(AsoAuthEngine.prototype, "ensureAuthenticated").mockImplementation(
      function (this: AsoAuthEngine) {
        return this.establishAppAdsSession();
      }
    );

    let markRenewalStarted!: () => void;
    const renewalStarted = new Promise<void>((resolve) => { markRenewalStarted = resolve; });
    let finishRenewal!: () => void;
    const renewalResponse = new Promise<void>((resolve) => { finishRenewal = resolve; });
    request
      .mockResolvedValueOnce({ status: 200, headers: {} })
      .mockImplementationOnce(async () => {
        markRenewalStarted();
        await renewalResponse;
        return {
          status: 200,
          headers: { "set-cookie": ["session=renewed; Path=/; Secure; HttpOnly"] },
        };
      })
      .mockRejectedValueOnce(new Error("Saved session needs sign-in"))
      .mockResolvedValueOnce({ status: 200, headers: {} })
      .mockResolvedValueOnce({
        status: 200,
        headers: { "set-cookie": ["session=signed-in; Path=/; Secure; HttpOnly"] },
      });
    const dashboard = new AsoAuthService(dashboardStore);
    const cli = new AsoAuthService(cliStore);
    const url = "https://app-ads.apple.com/cm/api/v2/keywords/popularities";

    const renewal = dashboard.refreshSavedAppAdsSession(url, "session=original");
    await renewalStarted;
    try {
      await expect(cli.reAuthenticate()).resolves.toBe("session=signed-in");
    } finally {
      finishRenewal();
    }

    await expect(renewal).resolves.toBe("session=signed-in");
    await expect(dashboard.getCookieHeader(url)).resolves.toBe("session=signed-in");
  });

  it("surfaces a SIRP init deadline on the first sign-in attempt", async () => {
    jest.spyOn(asoCookieStoreService, "loadCookies").mockResolvedValue([]);
    request
      .mockResolvedValueOnce({ status: 200, data: { authServiceKey: "key" }, headers: {} })
      .mockResolvedValueOnce({ status: 200, data: {}, headers: {} })
      .mockResolvedValueOnce({ status: 503, data: {}, headers: { "retry-after": "120" } });
    const service = new AsoAuthService();
    const retryAt = Date.now() + 120_000;

    await expect(service.reAuthenticate({
      forcePromptCredentials: true,
      promptHandler: {
        prompt: async (prompt) =>
          prompt.kind === "apple_credentials"
            ? { kind: "apple_credentials", appleId: "user@example.com", password: "pw" }
            : { kind: "remember_credentials", remember: false },
      },
    })).rejects.toMatchObject({
      statusCode: 503,
      retryAt,
      message: expect.stringContaining(new Date(retryAt).toISOString()),
    });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[2][0].url).toContain("/signin/init");
    expect(getAppleRetryCooldown("auth:idmsa.apple.com")).toEqual({
      statusCode: 503,
      retryAt,
    });
  });

  it("records the redirect destination and blocks a later redirect before it is sent", async () => {
    jest.spyOn(asoCookieStoreService, "loadSession").mockResolvedValue({
      version: "fixture",
      cookies: [
        {
          name: "session",
          value: "1",
          domain: "app-ads.apple.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
        },
      ],
    });
    const destination = "https://app-ads.apple.com/cm/app";
    const reachedDestination = jest.fn();
    request.mockImplementation(async (config) => {
      try {
        config.beforeRedirect?.(
          { href: destination },
          { statusCode: 302, headers: {} },
          { url: config.url!, method: "GET", headers: {} }
        );
      } catch (cause) {
        throw Object.assign(new Error("Redirect failed"), { cause });
      }
      reachedDestination();
      return {
        status: 429,
        data: {},
        headers: { "retry-after": "120" },
        request: { res: { responseUrl: destination } },
      };
    });
    const service = new AsoAuthService();
    const retryAt = Date.now() + 120_000;

    await expect(service.reAuthenticate()).rejects.toMatchObject({ statusCode: 429, retryAt });
    const initiatingHost = new URL(request.mock.calls[0][0].url!).host;
    expect(getAppleRetryCooldown(`auth:${initiatingHost}`)).toBeNull();
    expect(getAppleRetryCooldown("auth:app-ads.apple.com")).toEqual({
      statusCode: 429,
      retryAt,
    });

    await expect(service.reAuthenticate()).rejects.toMatchObject({ statusCode: 429, retryAt });
    expect(request).toHaveBeenCalledTimes(2);
    expect(reachedDestination).toHaveBeenCalledTimes(1);
  });
});
