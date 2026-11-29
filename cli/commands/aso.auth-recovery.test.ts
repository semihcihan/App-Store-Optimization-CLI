import type { AxiosRequestConfig } from "axios";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import inquirer from "inquirer";
import asoCommand from "./aso";
import { createDashboardAuthStateManager } from "../dashboard-server/auth-state";
import { getKeywordFailures } from "../db/aso-keyword-failures";
import { closeDbForTests } from "../db/store";
import {
  asoCookieStoreService,
  type StoredCookie,
} from "../services/auth/aso-cookie-store-service";
import { asoAuthService } from "../services/auth/aso-auth-service";
import { asoKeychainService } from "../services/auth/aso-keychain-service";
import * as localCache from "../services/keywords/aso-local-cache-service";
import { asoPopularityService, PopularityAuthRecovery } from "../services/keywords/aso-popularity-service";
import { getAppleRetryCooldown } from "../services/runtime/apple-retry-cooldown";
import {
  emitStdoutRuntimeFailure,
  toMachineReadableErrorMessage,
} from "../services/runtime/stdout-contract";
import { handleAsoEvaluateKeywords } from "../mcp/services/aso-evaluate-keywords";
import { runAsoCommand } from "../mcp/execute-aso-cli";

jest.mock("../mcp/execute-aso-cli", () => ({
  ...jest.requireActual("../mcp/execute-aso-cli"),
  runAsoCommand: jest.fn(),
}));

jest.mock("axios", () => {
  const actual = jest.requireActual<typeof import("axios")>("axios");
  const request = jest.fn();
  return {
    __esModule: true,
    default: {
      ...actual.default,
      create: () =>
        Object.assign(actual.default.create(), {
          request,
          post: (url: string, data: unknown, config: AxiosRequestConfig) =>
            request({ ...config, method: "post", url, data }),
        }),
    },
    request,
  };
});

const request = jest.requireMock("axios").request as jest.Mock;
const popularityPath = "/cm/api/v2/keywords/popularities";
const terms = ["first term", "second term"];

function cookie(name: string, domain: string, path = "/"): StoredCookie {
  return {
    name,
    value: "fixture",
    domain,
    path,
    expires: -1,
    httpOnly: true,
    secure: true,
  };
}

describe("aso keyword authentication recovery", () => {
  let dbDir: string;
  let cookies: StoredCookie[];
  let popularityRequests: Array<{ terms: string[]; cookie: unknown }>;
  let credentialLogins: number;
  let shouldRenew: boolean;
  let popularityStatus: (attempt: number) => number;
  let signInStatus: number;
  let landingRedirect: "direct" | "intermediate" | undefined;
  let retryAfter: string | undefined;
  let renewalStatus: number | undefined;
  let issueApiCookie: boolean;
  let signInRedirect: boolean;
  let webTwoFactor: boolean;

  beforeEach(() => {
    dbDir = mkdtempSync(join(tmpdir(), "aso-cli-auth-recovery-"));
    jest.replaceProperty(process, "env", {
      ...process.env,
      ASO_DB_PATH: join(dbDir, "test.sqlite"),
      ASO_PRIMARY_APP_ID: "12345",
      ASO_RETRY_MAX_ATTEMPTS: "1",
      ASO_AUTH_MODE: "legacy",
      ASO_APPLE_WIDGET_KEY: "fixture",
    });
    cookies = [
      cookie("identity", "idmsa.apple.com"),
      cookie("legacyLanding", "app.searchads.apple.com"),
      cookie("landing", "app-ads.apple.com", "/cm/app"),
      cookie("api", "app-ads.apple.com", popularityPath),
    ];
    popularityRequests = [];
    credentialLogins = 0;
    shouldRenew = false;
    popularityStatus = () => 401;
    signInStatus = 200;
    landingRedirect = undefined;
    retryAfter = undefined;
    renewalStatus = undefined;
    issueApiCookie = true;
    signInRedirect = false;
    webTwoFactor = false;
    jest
      .spyOn(asoKeychainService, "clearCredentials")
      .mockResolvedValue(undefined);
    jest
      .spyOn(localCache, "enrichAsoKeywordsLocal")
      .mockImplementation(async (_country, items) => ({
        failedKeywords: [],
        items: items.map(({ keyword, popularity }) => ({
          keyword,
          popularity,
          difficultyScore: 20,
          minDifficultyScore: 20,
          isBrandKeyword: null,
          appCount: 0,
          orderedAppIds: [],
          keywordMatch: "none",
          orderExpiresAt: "2099-01-01T00:00:00Z",
          popularityExpiresAt: "2099-01-01T00:00:00Z",
        })),
      }));
    jest
      .spyOn(asoCookieStoreService, "loadCookies")
      .mockImplementation(async () => cookies);
    jest
      .spyOn(asoCookieStoreService, "loadSession")
      .mockImplementation(async () => ({
        cookies,
        version: "fixture",
      }));
    jest
      .spyOn(asoCookieStoreService, "saveCookiesIfCurrent")
      .mockImplementation(async (updated) => {
        cookies = updated;
        return true;
      });
    jest
      .spyOn(asoCookieStoreService, "saveCookies")
      .mockImplementation(async (updated) => {
        cookies = updated;
      });
    jest.spyOn(asoKeychainService, "loadCredentials").mockResolvedValue({
      appleId: "fixture@example.com",
      password: "fixture",
    });
    jest.spyOn(inquirer, "prompt").mockImplementation(() => {
      throw new Error("Unexpected terminal prompt");
    });
    request.mockImplementation(async (config: AxiosRequestConfig) => {
      const url = new URL(config.url!);
      if (url.pathname === popularityPath) {
        const body = config.data as { terms: string[] };
        popularityRequests.push({
          terms: body.terms,
          cookie: config.headers?.Cookie,
        });
        const status = popularityStatus(popularityRequests.length);
        if (signInRedirect && popularityRequests.length === 1) {
          return {
            status: 200,
            headers: {},
            data: "<html>Sign in</html>",
            request: {
              res: {
                responseUrl: "https://idmsa.apple.com/IDMSWebAuth/signin",
              },
            },
          };
        }
        return {
          status,
          headers: retryAfter ? { "retry-after": retryAfter } : {},
          data:
            status === 200
              ? {
                  status: "success",
                  data: body.terms.map((name) => ({ name, popularity: 25 })),
                }
              : {},
        };
      }
      if (
        url.pathname === "/appleauth/auth/signin" &&
        config.method === "post"
      ) {
        credentialLogins++;
        return {
          status: signInStatus,
          data: {},
          headers:
            signInStatus === 409
              ? { scnt: "challenge", "x-apple-id-session-id": "challenge" }
              : signInStatus === 403
                ? { "set-cookie": ["itctx=fixture; Path=/"] }
                : {},
        };
      }
      if (
        url.hostname === "app-ads.apple.com" &&
        url.pathname.startsWith("/cm/app")
      ) {
        if (renewalStatus) {
          return { status: renewalStatus, headers: { "retry-after": "120" } };
        }
        if (landingRedirect && credentialLogins === 0) {
          return {
            status: 302,
            headers: {
              location:
                landingRedirect === "intermediate" && url.pathname === "/cm/app"
                  ? "/cm/app/"
                  : "https://idmsa.apple.com/IDMSWebAuth/signin",
            },
          };
        }
        const value =
          credentialLogins > 0 ? "signed-in" : shouldRenew ? "renewed" : null;
        return {
          status: 200,
          headers: value ? {
            "set-cookie": [issueApiCookie
              ? `api=${value}; Path=${popularityPath}; Secure`
              : "landing=fixture; Path=/cm/app; Secure"],
          } : {},
        };
      }
      if (url.pathname === "/appleauth/auth" && signInStatus === 409) {
        if (!webTwoFactor)
          throw new Error("Unexpected verification methods request");
        return {
          status: 200,
          headers: {},
          data: {
            trustedDevices: [{ id: "fixture" }],
            securityCode: { length: 6 },
          },
        };
      }
      if (url.pathname.endsWith("/verify/trusteddevice/securitycode"))
        return {
          status: 204,
          data: {},
          headers: {
            scnt: "verified",
            "x-apple-id-session-id": "verified-session",
          },
        };
      if (url.pathname === "/IDMSWebAuth/signin" && config.method === "post")
        return {
          status: 302,
          headers: { location: "https://app.searchads.apple.com/cm/app" },
        };
      if (url.hostname === "app.searchads.apple.com")
        return {
          status: 302,
          headers: { location: "https://app-ads.apple.com/cm/app" },
        };
      if (url.hostname === "idmsa.apple.com")
        return { status: 200, headers: {}, data: {} };
      throw new Error(
        `Unexpected fixture request to ${url.hostname}${url.pathname}`
      );
    });
  });

  afterEach(() => {
    closeDbForTests();
    rmSync(dbDir, { recursive: true, force: true });
    request.mockReset();
    jest.restoreAllMocks();
  });

  function runKeywords(
    options: { stdout?: boolean; "min-popularity"?: number } = {}
  ) {
    return asoCommand.handler({
      _: [],
      $0: "aso",
      subcommand: "keywords",
      country: "US",
      terms: terms.join(","),
      associate: false,
      ...options,
    });
  }

  it("stops after one credential login when both uncached terms keep getting 401", async () => {
    const failure = await Promise.resolve(runKeywords()).catch(
      (error) => error
    );

    expect({
      credentialLogins,
      batches: popularityRequests.map((attempt) => attempt.terms),
      code: failure?.code,
    }).toEqual({
      credentialLogins: 1,
      batches: [terms, terms, terms],
      code: "ASO_AUTH_REAUTH_REQUIRED",
    });
    expect(popularityRequests.map((attempt) => attempt.cookie)).toEqual([
      "api=fixture",
      "api=fixture",
      "api=signed-in",
    ]);
    expect(asoKeychainService.loadCredentials).toHaveBeenCalledTimes(1);
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });
  it("reports a terminal rejection from a missing API cookie using the same allowance", async () => {
    cookies = cookies.filter(({ name }) => name !== "api");
    await expect(runKeywords()).rejects.toMatchObject({
      code: "ASO_AUTH_REAUTH_REQUIRED",
      terminal: true,
    });
    expect(credentialLogins).toBe(1);
    expect(popularityRequests).toEqual([{ terms, cookie: "api=signed-in" }]);
  });

  it("returns metrics from a renewed API cookie without a credential login", async () => {
    shouldRenew = true;
    popularityStatus = (attempt) => (attempt === 1 ? 401 : 200);
    const output = jest.spyOn(console, "log").mockImplementation(() => {});

    await runKeywords({ stdout: true });

    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(output.mock.calls[0][0]).items).toEqual(
      terms.map((keyword) =>
        expect.objectContaining({ keyword, popularity: 25 })
      )
    );
    expect(popularityRequests).toEqual([
      { terms, cookie: "api=fixture" },
      { terms, cookie: "api=renewed" },
    ]);
    expect(credentialLogins).toBe(0);
    expect(asoKeychainService.loadCredentials).not.toHaveBeenCalled();
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });

  it("uses saved credentials if popularity rejects a session renewed by dashboard sign-in", async () => {
    shouldRenew = true;
    popularityStatus = () => credentialLogins ? 200 : 401;
    const auth = createDashboardAuthStateManager({
      reAuthenticate: (options) => asoAuthService.reAuthenticate(options),
      onError: jest.fn(),
    });
    expect(auth.start()).toBe(true);
    const joined = auth.activeSignIn()!;
    const recovery = new PopularityAuthRecovery(
      () => auth.signInWithCredentials((signIn) => signIn.result),
      () => auth.activeSignIn()?.result
    );
    await expect(asoPopularityService.fetchKeywordPopularitiesWithFailures(terms, { authRecovery: recovery }))
      .resolves.toEqual({ popularities: { "first term": 25, "second term": 25 }, failedKeywords: [] });
    await expect(joined.result).resolves.toBe("saved-session");
    expect(popularityRequests).toEqual([
      { terms, cookie: "api=renewed" },
      { terms, cookie: "api=signed-in" },
    ]);
    expect(asoKeychainService.loadCredentials).toHaveBeenCalledTimes(1);
    expect(credentialLogins).toBe(1);
  });

  it.each(["followed", "direct", "intermediate"] as const)(
    "signs in when sign-in is confirmed by the %s redirect",
    async (redirect) => {
      signInRedirect = redirect === "followed";
      landingRedirect = redirect === "followed" ? undefined : redirect;
      popularityStatus = () =>
        credentialLogins ? 200 : redirect === "followed" ? 401 : 503;
      await runKeywords();
      expect(credentialLogins).toBe(1);
      expect(popularityRequests[popularityRequests.length - 1]).toEqual({
        terms,
        cookie: "api=signed-in",
      });
      expect(
        popularityRequests.every(
          (attempt) => attempt.terms.join() === terms.join()
        )
      ).toBe(true);
    }
  );

  it.each([429, 503])(
    "preserves a %i deadline without signing in or isolating the terms",
    async (status) => {
      popularityStatus = () => status;
      retryAfter = "120";
      const failure = await Promise.resolve(runKeywords()).catch(
        (error) => error
      );
      expect(failure?.message).toContain("Retry after");
      expect(getKeywordFailures("US", terms)).toEqual(
        terms.map((keyword) =>
          expect.objectContaining({
            normalizedKeyword: keyword,
            statusCode: status,
            message: expect.stringContaining("Retry after"),
          })
        )
      );
      expect(popularityRequests).toHaveLength(1);
      expect(credentialLogins).toBe(0);
      expect(asoKeychainService.loadCredentials).not.toHaveBeenCalled();
    }
  );

  it.each([429, 503])("surfaces a renewal HTTP %i deadline in stdout mode before looking up credentials", async (status) => {
    renewalStatus = status;
    jest.mocked(asoKeychainService.loadCredentials).mockResolvedValue(null);

    await expect(runKeywords({ stdout: true })).rejects.toThrow(/Retry after \d{4}-\d{2}-\d{2}T/);
    expect(popularityRequests).toHaveLength(1);
    expect(getKeywordFailures("US", terms)).toEqual(
      terms.map((keyword) => expect.objectContaining({
        normalizedKeyword: keyword,
        statusCode: status,
        message: expect.stringContaining("Retry after"),
      }))
    );
    expect(asoKeychainService.loadCredentials).not.toHaveBeenCalled();
    expect(credentialLogins).toBe(0);
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });

  it("preserves the deadline for every keyword that joins a dashboard renewal", async () => {
    renewalStatus = 503;
    const auth = createDashboardAuthStateManager({
      reAuthenticate: (options) => asoAuthService.reAuthenticate(options),
      onError: jest.fn(),
    });
    expect(auth.start()).toBe(true);
    const signInWithCredentials = jest.fn(async () => {});
    const recovery = new PopularityAuthRecovery(signInWithCredentials, () => auth.activeSignIn()?.result);
    const result = await asoPopularityService.fetchKeywordPopularitiesWithFailures(terms, { authRecovery: recovery });

    const cooldown = getAppleRetryCooldown("auth:app-ads.apple.com");
    expect(cooldown?.retryAt).toBeGreaterThan(Date.now());
    expect(result.popularities).toEqual({});
    expect(result.failedKeywords).toEqual(terms.map((keyword) => expect.objectContaining({
      keyword,
      stage: "popularity",
      statusCode: 503,
      retryable: true,
      retryAt: cooldown?.retryAt,
      attempts: 0,
    })));
    expect(popularityRequests).toHaveLength(0);
    expect(signInWithCredentials).not.toHaveBeenCalled();
    expect(asoKeychainService.loadCredentials).not.toHaveBeenCalled();
  });

  it("preserves the retry deadline and attempt count when dashboard renewal starts during replay", async () => {
    shouldRenew = true;
    const auth = createDashboardAuthStateManager({
      reAuthenticate: (options) => asoAuthService.reAuthenticate(options),
      onError: jest.fn(),
    });
    let releaseRenewal!: () => void;
    const renewal = new Promise<void>((resolve) => { releaseRenewal = resolve; });
    const loadSession = jest.mocked(asoCookieStoreService.loadSession);
    loadSession
      .mockImplementationOnce(loadSession.getMockImplementation()!)
      .mockImplementationOnce(async () => {
        await renewal;
        return { cookies, version: "fixture" };
      });
    popularityStatus = (attempt) => {
      if (attempt === 2) {
        renewalStatus = 503;
        expect(auth.start()).toBe(true);
      }
      return 401;
    };
    const recovery = new PopularityAuthRecovery(
      () => auth.signInWithCredentials((signIn) => {
        releaseRenewal();
        return signIn.result;
      }),
      () => auth.activeSignIn()?.result
    );
    const result = await asoPopularityService.fetchKeywordPopularitiesWithFailures(terms, { authRecovery: recovery });

    const cooldown = getAppleRetryCooldown("auth:app-ads.apple.com");
    expect(cooldown?.retryAt).toBeGreaterThan(Date.now());
    expect(result).toEqual({
      popularities: {},
      failedKeywords: terms.map((keyword) => expect.objectContaining({
        keyword, stage: "popularity", statusCode: 503, retryable: true, retryAt: cooldown?.retryAt, attempts: 1,
      })),
    });
    expect(popularityRequests).toEqual([
      { terms, cookie: "api=fixture" },
      { terms, cookie: "api=renewed" },
    ]);
    expect(asoKeychainService.loadCredentials).not.toHaveBeenCalled();

    renewalStatus = undefined;
    popularityStatus = () => credentialLogins ? 200 : 401;
    jest.spyOn(Date, "now").mockReturnValue(cooldown!.retryAt + 1);
    await expect(asoPopularityService.fetchKeywordPopularitiesWithFailures(terms, { authRecovery: recovery }))
      .resolves.toEqual({ popularities: { "first term": 25, "second term": 25 }, failedKeywords: [] });
    expect(credentialLogins).toBe(1);
  });

  it("plain non-TTY keywords stop before asking Apple for verification methods", async () => {
    const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    try {
      signInStatus = 409;
      await expect(runKeywords()).rejects.toThrow(
        "Interactive terminal is required to complete Apple two-factor authentication"
      );
      expect(credentialLogins).toBe(1);
      expect(inquirer.prompt).not.toHaveBeenCalled();
    } finally {
      if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  it("accepts browser 2FA and establishes the API-scoped session", async () => {
    signInStatus = 409;
    webTwoFactor = true;
    const prompt = jest.fn(async () => ({
      kind: "verification_code" as const,
      code: "123456",
    }));
    await expect(
      asoAuthService.reAuthenticate({
        skipSavedSession: true,
        promptHandler: { prompt },
      })
    ).resolves.toBe("api=signed-in");
    expect(prompt).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "verification_code" })
    );
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringMatching(/\/2sv\/trust$/),
        headers: expect.objectContaining({
          scnt: "verified",
          "X-Apple-Id-Session-Id": "verified-session",
        }),
      })
    );
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });

  it("allows standalone auth to reuse an API-only cookie without fetching keywords", async () => {
    cookies = cookies.filter(({ name }) => name === "api");
    delete process.env.ASO_PRIMARY_APP_ID;
    await asoCommand.handler({ _: [], $0: "aso", subcommand: "auth" });
    expect(asoKeychainService.loadCredentials).not.toHaveBeenCalled();
    expect(popularityRequests).toHaveLength(0);
  });

  it("fails standalone auth before saving a credential session that has no API cookie", async () => {
    cookies = [];
    issueApiCookie = false;
    delete process.env.ASO_PRIMARY_APP_ID;
    await expect(asoCommand.handler({ _: [], $0: "aso", subcommand: "auth" }))
      .rejects.toThrow("did not establish a Search Ads API session");
    expect(credentialLogins).toBe(1);
    expect(asoCookieStoreService.saveCookies).not.toHaveBeenCalled();
    expect(popularityRequests).toHaveLength(0);
  });

  it("preserves saved credentials when Apple returns 403 with its account-setup signal", async () => {
    signInStatus = 403;
    await expect(runKeywords()).rejects.toThrow(
      "Sign in on the web once and verify account access"
    );
    expect(credentialLogins).toBe(1);
    expect(asoKeychainService.clearCredentials).not.toHaveBeenCalled();
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });

  it.each(["success", "persistent", "two-factor"] as const)(
    "keeps one stdout envelope and recovery allowance through MCP for %s",
    async (outcome) => {
      popularityStatus = () =>
        outcome === "success" && credentialLogins ? 200 : 401;
      signInStatus = outcome === "two-factor" ? 409 : 200;
      const stdout = jest
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const output = jest
        .spyOn(console, "log")
        .mockImplementation((message) => {
          process.stdout.write(`${message}
`);
        });
      let envelope: unknown;
      jest.mocked(runAsoCommand).mockImplementationOnce(async (args) => {
        let exitCode = 0;
        try {
          await runKeywords({ stdout: args.includes("--stdout") });
        } catch (error) {
          exitCode = 1;
          emitStdoutRuntimeFailure(toMachineReadableErrorMessage(error));
        }
        const [line] = stdout.mock.calls;
        expect(stdout).toHaveBeenCalledTimes(1);
        envelope = JSON.parse(String(line[0]));
        stdout.mockRestore();
        output.mockRestore();
        return { stdout: String(line[0]), stderr: "", exitCode };
      });

      const result = await handleAsoEvaluateKeywords({ keywords: terms });
      expect(result.isError ?? false).toBe(outcome !== "success");
      expect(credentialLogins).toBe(1);
      expect(popularityRequests.map(({ terms: batch }) => batch)).toEqual(
        outcome === "two-factor" ? [terms, terms] : [terms, terms, terms]
      );
      expect(inquirer.prompt).not.toHaveBeenCalled();
      if (outcome === "success") {
        expect(envelope).toMatchObject({
          items: expect.any(Array),
          failedKeywords: [],
          filteredOut: [],
        });
      } else {
        expect(envelope).toEqual({
          error: {
            code: "CLI_RUNTIME_ERROR",
            message: expect.stringContaining(
              outcome === "two-factor"
                ? "Run 'aso auth' in a terminal"
                : "rejected the session after sign-in"
            ),
          },
        });
      }
    }
  );
});
