import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { logger } from "../utils/logger";

jest.mock("../services/keywords/keyword-pipeline-service", () => ({
  keywordPipelineService: {
    parseKeywords: jest.fn(),
    run: jest.fn(),
  },
}));

jest.mock("../dashboard-server", () => ({
  startDashboard: jest.fn(),
}));

jest.mock("../services/auth/aso-keychain-service", () => ({
  asoKeychainService: {
    clearCredentials: jest.fn(),
  },
}));

jest.mock("../services/auth/aso-cookie-store-service", () => ({
  asoCookieStoreService: {
    clearCookies: jest.fn(),
  },
}));

jest.mock("../services/keywords/aso-adam-id-service", () => ({
  resolveAsoAdamId: jest.fn(),
}));

jest.mock("../services/auth/aso-auth-service", () => ({
  asoAuthService: {
    reAuthenticate: jest.fn(),
  },
}));

jest.mock("../services/keywords/aso-research-keyword-service", () => ({
  saveKeywordsToResearchApp: jest.fn(),
  resolveKeywordAssociationAppId: jest.fn(
    (appId?: string) => appId?.trim() || "research"
  ),
}));

jest.mock("../db/app-keywords", () => ({
  listByApp: jest.fn(),
}));

jest.mock("../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
  },
}));

import asoCommand from "./aso";
import { keywordPipelineService } from "../services/keywords/keyword-pipeline-service";
import { startDashboard } from "../dashboard-server";
import { asoKeychainService } from "../services/auth/aso-keychain-service";
import { asoCookieStoreService } from "../services/auth/aso-cookie-store-service";
import { resolveAsoAdamId } from "../services/keywords/aso-adam-id-service";
import { asoAuthService } from "../services/auth/aso-auth-service";
import {
  resolveKeywordAssociationAppId,
  saveKeywordsToResearchApp,
} from "../services/keywords/aso-research-keyword-service";
import { listByApp } from "../db/app-keywords";

describe("aso command", () => {
  const mockLogger = jest.mocked(logger);
  const consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue([]);
    jest.mocked(keywordPipelineService.run).mockResolvedValue({
      items: [],
      failedKeywords: [],
      filteredOut: [],
    } as any);
    jest.mocked(resolveAsoAdamId).mockResolvedValue("1234567890");
    jest.mocked(saveKeywordsToResearchApp).mockReturnValue(0);
    jest
      .mocked(resolveKeywordAssociationAppId)
      .mockImplementation((appId?: string) => appId?.trim() || "research");
    jest.mocked(listByApp).mockReturnValue([]);
    jest.mocked(asoAuthService.reAuthenticate).mockResolvedValue("cookie=value");
  });

  it("starts dashboard when no keywords are provided", async () => {
    await asoCommand.handler?.({
      country: "US",
      terms: undefined,
    } as any);

    expect(startDashboard).toHaveBeenCalledWith(true);
    expect(resolveAsoAdamId).not.toHaveBeenCalled();
    expect(keywordPipelineService.run).not.toHaveBeenCalled();
  });

  it("resets saved ASO auth state with reset-credentials subcommand", async () => {
    await asoCommand.handler?.({
      subcommand: "reset-credentials",
    } as any);

    expect(asoKeychainService.clearCredentials).toHaveBeenCalledTimes(1);
    expect(asoCookieStoreService.clearCookies).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).toHaveBeenCalledWith(
      "Reset ASO credentials/cookies."
    );
    expect(startDashboard).not.toHaveBeenCalled();
    expect(keywordPipelineService.run).not.toHaveBeenCalled();
    expect(resolveAsoAdamId).not.toHaveBeenCalled();
  });

  it.each([
    [true, false, "macOS Keychain credentials"],
    [false, true, "local Apple Search Ads cookies"],
    [true, true, "macOS Keychain credentials and local Apple Search Ads cookies"],
  ])("reports a partial reset and allows retry (Keychain=%s, cookies=%s)", async (keychain, cookies, store) => {
    if (keychain) jest.mocked(asoKeychainService.clearCredentials).mockRejectedValueOnce(new Error("denied"));
    if (cookies) jest.mocked(asoCookieStoreService.clearCookies).mockRejectedValueOnce(new Error("denied"));
    const reset = () => asoCommand.handler({ _: [], $0: "aso", subcommand: "reset-credentials" });
    await expect(reset()).rejects.toThrow(`Could not remove ${store}`);
    expect(asoKeychainService.clearCredentials).toHaveBeenCalledTimes(1);
    expect(asoCookieStoreService.clearCookies).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).not.toHaveBeenCalled();

    await expect(reset()).resolves.toBeUndefined();
    expect(mockLogger.info).toHaveBeenCalledTimes(1);
  });

  it("fetches keywords in `aso keywords` mode and persists requested keywords when no filters", async () => {
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue(["term"]);
    jest.mocked(keywordPipelineService.run).mockResolvedValue({
      items: [{ keyword: "term", popularity: 42 } as any],
      failedKeywords: [],
      filteredOut: [],
    } as any);
    jest.mocked(saveKeywordsToResearchApp).mockReturnValue(1);

    await asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      terms: "term",
    } as any);

    expect(keywordPipelineService.run).toHaveBeenCalledWith("US", ["term"], {
      filters: {
        minPopularity: undefined,
        maxDifficulty: undefined,
      },
    });
    expect(resolveAsoAdamId).toHaveBeenCalledWith({
      adamId: undefined,
      allowPrompt: true,
    });
    expect(saveKeywordsToResearchApp).toHaveBeenCalledWith(
      ["term"],
      "US",
      undefined
    );
    expect(startDashboard).not.toHaveBeenCalled();
  });

  it("persists only accepted keywords when filters are active", async () => {
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue([
      "term",
      "too-hard",
    ]);
    jest.mocked(keywordPipelineService.run).mockResolvedValue({
      items: [{ keyword: "term", popularity: 42, difficultyScore: 20 } as any],
      failedKeywords: [],
      filteredOut: [{ keyword: "too-hard", reason: "high_difficulty" }],
    } as any);

    await asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      terms: "term,too-hard",
      "min-popularity": 10,
      "max-difficulty": 30,
    } as any);

    expect(keywordPipelineService.run).toHaveBeenCalledWith("US", ["term", "too-hard"], {
      filters: {
        minPopularity: 10,
        maxDifficulty: 30,
      },
    });
    expect(saveKeywordsToResearchApp).toHaveBeenCalledWith(
      ["term"],
      "US",
      undefined
    );
  });

  it("does not save requested keywords when command ends with all-keywords-failed error and no filters", async () => {
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue(["failed-term"]);
    jest
      .mocked(keywordPipelineService.run)
      .mockRejectedValue(new Error("All keywords failed (1): failed-term:FAILED(500)"));

    await expect(
      asoCommand.handler?.({
        subcommand: "keywords",
        country: "US",
        terms: "failed-term",
      } as any)
    ).rejects.toThrow("All keywords failed");

    expect(saveKeywordsToResearchApp).not.toHaveBeenCalled();
  });

  it("does not save requested keywords on all-keywords-failed when filters are active", async () => {
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue(["failed-term"]);
    jest
      .mocked(keywordPipelineService.run)
      .mockRejectedValue(new Error("All keywords failed (1): failed-term:FAILED(500)"));

    await expect(
      asoCommand.handler?.({
        subcommand: "keywords",
        country: "US",
        terms: "failed-term",
        "min-popularity": 10,
      } as any)
    ).rejects.toThrow("All keywords failed");

    expect(saveKeywordsToResearchApp).not.toHaveBeenCalled();
  });

  it("does not launch the dashboard when the primary app ID cannot be saved", async () => {
    const failure = Object.assign(new Error("readonly database"), { code: "SQLITE_READONLY" });
    jest.mocked(resolveAsoAdamId).mockRejectedValueOnce(failure);
    await expect(asoCommand.handler?.({ country: "US", "primary-app-id": "123" } as any))
      .rejects.toBe(failure);
    expect(startDashboard).not.toHaveBeenCalled();
  });

  it("saves provided primary app id and reuses it for this run", async () => {
    await asoCommand.handler?.({
      country: "US",
      terms: undefined,
      "primary-app-id": "555666777",
    } as any);

    expect(resolveAsoAdamId).toHaveBeenCalledWith({
      adamId: "555666777",
      allowPrompt: false,
    });
    expect(startDashboard).toHaveBeenCalledWith(true);
  });

  it("runs `aso auth` subcommand and only performs reauthentication", async () => {
    await asoCommand.handler?.({
      subcommand: "auth",
    } as any);

    expect(asoAuthService.reAuthenticate).toHaveBeenCalledTimes(1);
    expect(resolveAsoAdamId).not.toHaveBeenCalled();
    expect(startDashboard).not.toHaveBeenCalled();
    expect(keywordPipelineService.run).not.toHaveBeenCalled();
  });

  it("fails fast when --stdout is used without keyword terms in keywords mode", async () => {
    await expect(
      asoCommand.handler?.({
        subcommand: "keywords",
        country: "US",
        stdout: true,
        terms: undefined,
      } as any)
    ).rejects.toThrow(
      "`aso keywords` requires a comma-separated keyword argument."
    );

    expect(resolveAsoAdamId).not.toHaveBeenCalled();
    expect(keywordPipelineService.run).not.toHaveBeenCalled();
  });

  it("fails fast when more than 100 keywords are provided", async () => {
    const tooManyKeywords = Array.from({ length: 101 }, (_, index) => `term-${index}`);
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue(tooManyKeywords);

    await expect(
      asoCommand.handler?.({
        subcommand: "keywords",
        country: "US",
        terms: tooManyKeywords.join(","),
      } as any)
    ).rejects.toThrow("A maximum of 100 keywords is supported per call");

    expect(resolveAsoAdamId).not.toHaveBeenCalled();
    expect(keywordPipelineService.run).not.toHaveBeenCalled();
  });

  it("rejects keyword flags on dashboard command", async () => {
    await expect(
      asoCommand.handler?.({
        country: "US",
        associate: false,
      } as any)
    ).rejects.toThrow(
      "Keyword options are only supported in `aso keywords`."
    );
  });

  it("uses non-interactive keyword fetch in --stdout mode and prints JSON", async () => {
    const result = {
      items: [{ keyword: "term", popularity: 42 }],
      failedKeywords: [],
      filteredOut: [],
    };
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue(["term"]);
    jest.mocked(keywordPipelineService.run).mockResolvedValue(result as any);

    await asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      stdout: true,
      terms: "term",
      "min-popularity": 12,
      "max-difficulty": 33,
    } as any);

    expect(keywordPipelineService.run).toHaveBeenCalledWith("US", ["term"], {
      authRecovery: expect.objectContaining({ signIn: expect.any(Function) }),
      filters: {
        minPopularity: 12,
        maxDifficulty: 33,
      },
    });
    expect(resolveAsoAdamId).toHaveBeenCalledWith({
      adamId: undefined,
      allowPrompt: false,
    });
    expect(saveKeywordsToResearchApp).toHaveBeenCalledWith(
      ["term"],
      "US",
      undefined
    );
    expect(mockLogger.info).not.toHaveBeenCalled();
    expect(mockLogger.debug).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(JSON.stringify(result, null, 2));
    expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
  });

  it("persists to provided app id", async () => {
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue(["term"]);
    jest.mocked(keywordPipelineService.run).mockResolvedValue({
      items: [{ keyword: "term", popularity: 42 } as any],
      failedKeywords: [],
      filteredOut: [],
    } as any);

    await asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      terms: "term",
      "app-id": "123456",
    } as any);

    expect(saveKeywordsToResearchApp).toHaveBeenCalledWith(
      ["term"],
      "US",
      "123456"
    );
  });

  it("skips association when --no-associate is set", async () => {
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue([
      "term",
      "term-2",
    ]);
    jest.mocked(keywordPipelineService.run).mockResolvedValue({
      items: [{ keyword: "term", popularity: 42 } as any],
      failedKeywords: [{ keyword: "term-2", reasonCode: "FAILED" } as any],
      filteredOut: [],
    } as any);

    await asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      terms: "term,term-2",
      associate: false,
      "app-id": "123456",
    } as any);

    expect(keywordPipelineService.run).toHaveBeenCalledWith("US", ["term", "term-2"], {
      filters: {
        minPopularity: undefined,
        maxDifficulty: undefined,
      },
    });
    expect(saveKeywordsToResearchApp).not.toHaveBeenCalled();
  });

  it("skips already associated keywords for the default research app", async () => {
    const fetchedResult = {
      items: [{ keyword: "new", popularity: 42 }],
      failedKeywords: [],
      filteredOut: [],
    };
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue([
      "existing",
      "new",
    ]);
    jest
      .mocked(listByApp)
      .mockReturnValue([{ appId: "research", keyword: "existing", country: "US" } as any]);
    jest.mocked(keywordPipelineService.run).mockResolvedValue(fetchedResult as any);

    await asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      stdout: true,
      terms: "existing,new",
      "exclude-existing": true,
    } as any);

    const expectedResult = {
      ...fetchedResult,
      filteredOut: [{ keyword: "existing", reason: "already_associated" }],
    };
    expect(listByApp).toHaveBeenCalledWith("research", "US");
    expect(keywordPipelineService.run).toHaveBeenCalledWith("US", ["new"], {
      authRecovery: expect.objectContaining({ signIn: expect.any(Function) }),
      filters: {
        minPopularity: undefined,
        maxDifficulty: undefined,
      },
    });
    expect(saveKeywordsToResearchApp).toHaveBeenCalledWith(
      ["new"],
      "US",
      "research"
    );
    expect(consoleLogSpy).toHaveBeenCalledWith(
      JSON.stringify(expectedResult, null, 2)
    );
  });

  it("scopes already associated keyword filtering to the provided app id", async () => {
    jest
      .mocked(resolveKeywordAssociationAppId)
      .mockImplementation((appId?: string) =>
        appId === "id123456" ? "123456" : appId?.trim() || "research"
      );
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue([
      "existing",
      "new",
    ]);
    jest
      .mocked(listByApp)
      .mockReturnValue([{ appId: "123456", keyword: "existing", country: "US" } as any]);
    jest.mocked(keywordPipelineService.run).mockResolvedValue({
      items: [{ keyword: "new", popularity: 42 }],
      failedKeywords: [],
      filteredOut: [],
    } as any);

    await asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      terms: "existing,new",
      "app-id": "id123456",
      "exclude-existing": true,
    } as any);

    expect(listByApp).toHaveBeenCalledWith("123456", "US");
    expect(keywordPipelineService.run).toHaveBeenCalledWith("US", ["new"], {
      filters: {
        minPopularity: undefined,
        maxDifficulty: undefined,
      },
    });
    expect(saveKeywordsToResearchApp).toHaveBeenCalledWith(
      ["new"],
      "US",
      "123456"
    );
  });

  it("prints a stdout envelope without evaluation when all keywords already exist", async () => {
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue(["existing"]);
    jest
      .mocked(listByApp)
      .mockReturnValue([{ appId: "research", keyword: "existing", country: "US" } as any]);

    await asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      stdout: true,
      terms: "existing",
      "exclude-existing": true,
    } as any);

    expect(resolveAsoAdamId).not.toHaveBeenCalled();
    expect(keywordPipelineService.run).not.toHaveBeenCalled();
    expect(saveKeywordsToResearchApp).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      JSON.stringify(
        {
          items: [],
          failedKeywords: [],
          filteredOut: [
            { keyword: "existing", reason: "already_associated" },
          ],
        },
        null,
        2
      )
    );
  });

  it("leaves terminal auth failures to the shared recovery path", async () => {
    const authRequiredError = Object.assign(new Error("auth required"), {
      code: "ASO_AUTH_REAUTH_REQUIRED",
    });
    jest.mocked(keywordPipelineService.parseKeywords).mockReturnValue(["term"]);
    jest.mocked(keywordPipelineService.run).mockRejectedValueOnce(authRequiredError);
    await expect(asoCommand.handler?.({
      subcommand: "keywords",
      country: "US",
      stdout: true,
      terms: "term",
    } as any)).rejects.toBe(authRequiredError);
    expect(keywordPipelineService.run).toHaveBeenCalledTimes(1);
    expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
  });
});
