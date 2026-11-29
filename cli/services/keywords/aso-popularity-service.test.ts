import { jest } from "@jest/globals";
import { asoPopularityService } from "./aso-popularity-service";
import { asoAuthService } from "../auth/aso-auth-service";
import { requestPopularitiesWithKwsRetry } from "./aso-apple-popularity-client";
import { getConfiguredAsoAdamId } from "./aso-adam-id-service";
import { reportAppleContractChange } from "./apple-http-trace";

jest.mock("../auth/aso-auth-service", () => ({
  asoAuthService: {
    getCookieHeader: jest.fn(),
    isAppAdsSignInRequired: jest.fn(),
    refreshSavedAppAdsSession: jest.fn(),
    reAuthenticate: jest.fn(),
  },
}));

jest.mock("./aso-apple-popularity-client", () => ({
  requestPopularitiesWithKwsRetry: jest.fn(),
  getPopularityRetryCooldown: jest.fn(),
}));

jest.mock("./aso-adam-id-service", () => ({
  getConfiguredAsoAdamId: jest.fn(),
}));
jest.mock("./apple-http-trace", () => ({
  reportAppleContractChange: jest.fn(),
  withAppleHttpTraceContext: jest.fn((error: Error) => error),
}));

const mockRequestPopularitiesWithKwsRetry = jest.mocked(
  requestPopularitiesWithKwsRetry
);
const mockReportAppleContractChange = jest.mocked(reportAppleContractChange);

describe("AsoPopularityService", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(asoAuthService.getCookieHeader).mockResolvedValue("cookie=value");
    jest.mocked(asoAuthService.isAppAdsSignInRequired).mockResolvedValue(false);
    jest.mocked(asoAuthService.refreshSavedAppAdsSession).mockResolvedValue(null);
    jest.mocked(getConfiguredAsoAdamId).mockReturnValue("1234567890");
  });

  describe("fetchKeywordPopularities", () => {
    it("throws when more than 100 keywords", async () => {
      const many = Array.from({ length: 101 }, (_, i) => `kw${i}`);
      await expect(
        asoPopularityService.fetchKeywordPopularities(many)
      ).rejects.toThrow("A maximum of 100 keywords is supported per call");
      expect(mockRequestPopularitiesWithKwsRetry).not.toHaveBeenCalled();
    });

    it("returns empty object for empty keywords", async () => {
      const result = await asoPopularityService.fetchKeywordPopularities([]);
      expect(result).toEqual({});
      expect(mockRequestPopularitiesWithKwsRetry).not.toHaveBeenCalled();
    });

    it("returns empty object when all keywords are whitespace", async () => {
      const result = await asoPopularityService.fetchKeywordPopularities([
        "  ",
        " ",
        "",
      ]);
      expect(result).toEqual({});
      expect(mockRequestPopularitiesWithKwsRetry).not.toHaveBeenCalled();
    });

    it("sanitizes keywords and maps response back to original casing", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 200,
        attempts: 1,
        data: {
          status: "success",
          data: [
            { name: "keyword", popularity: 42 },
            { name: "another", popularity: 10 },
          ],
        },
      });

      const result = await asoPopularityService.fetchKeywordPopularities([
        "Keyword",
        "ANOTHER",
      ]);

      expect(result).toEqual({ Keyword: 42, ANOTHER: 10 });
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledWith(
        ["keyword", "another"],
        "cookie=value",
        expect.any(String),
        expect.objectContaining({ refreshCookieHeader: expect.any(Function) })
      );
      expect(asoAuthService.getCookieHeader).toHaveBeenCalledWith(
        "https://app-ads.apple.com/cm/api/v2/keywords/popularities"
      );
    });

    it("skips items with null popularity", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 200,
        attempts: 1,
        data: {
          status: "success",
          data: [
            { name: "a", popularity: 1 },
            { name: "b", popularity: null },
            { name: "c", popularity: 3 },
          ],
        },
      });

      const result = await asoPopularityService.fetchKeywordPopularities([
        "a",
        "b",
        "c",
      ]);

      expect(result).toEqual({ a: 1, c: 3 });
    });

    it("throws ContextualError on non-200 response", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 500,
        attempts: 1,
        data: { status: "error" },
      });

      await expect(
        asoPopularityService.fetchKeywordPopularities(["test"])
      ).rejects.toThrow("Popularity API request failed with status 500");
    });

    it("throws when adam id is missing", async () => {
      jest.mocked(getConfiguredAsoAdamId).mockReturnValue(null);

      await expect(
        asoPopularityService.fetchKeywordPopularities(["test"])
      ).rejects.toThrow("Primary App ID is missing.");
      expect(mockRequestPopularitiesWithKwsRetry).not.toHaveBeenCalled();
    });

    it("throws ContextualError when status is not success", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 200,
        attempts: 1,
        data: { status: "error", error: { errors: [{ messageCode: "ERR" }] } },
      });

      await expect(
        asoPopularityService.fetchKeywordPopularities(["test"])
      ).rejects.toThrow("Popularity API request failed with status 200");
    });

    it("reauthenticates when getCookieHeader returns empty and retries", async () => {
      jest.mocked(asoAuthService.getCookieHeader).mockResolvedValueOnce("").mockResolvedValue("new-cookie");
      jest
        .mocked(asoAuthService.reAuthenticate)
        .mockResolvedValue("new-cookie");
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 200,
        attempts: 1,
        data: { status: "success", data: [{ name: "x", popularity: 1 }] },
      });

      const result = await asoPopularityService.fetchKeywordPopularities(["x"]);

      expect(asoAuthService.reAuthenticate).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ x: 1 });
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledWith(
        ["x"],
        "new-cookie",
        expect.any(String),
        expect.objectContaining({ refreshCookieHeader: expect.any(Function) })
      );
    });

    it("throws auth-required error without interactive recovery when cookie is missing", async () => {
      jest.mocked(asoAuthService.getCookieHeader).mockResolvedValue("");

      await expect(
        asoPopularityService.fetchKeywordPopularities(["x"], {
          allowInteractiveAuthRecovery: false,
        })
      ).rejects.toMatchObject({ code: "ASO_AUTH_REAUTH_REQUIRED" });
      expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
      expect(mockRequestPopularitiesWithKwsRetry).not.toHaveBeenCalled();
    });

    it("retries once after auth failure (401)", async () => {
      mockRequestPopularitiesWithKwsRetry
        .mockResolvedValueOnce({
          statusCode: 401,
          attempts: 1,
          data: {},
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          attempts: 1,
          data: { status: "success", data: [{ name: "y", popularity: 2 }] },
        });
      jest
        .mocked(asoAuthService.reAuthenticate)
        .mockResolvedValue("refreshed-cookie");

      const result = await asoPopularityService.fetchKeywordPopularities(["y"]);

      expect(asoAuthService.reAuthenticate).toHaveBeenCalledTimes(1);
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ y: 2 });
    });

    it("does not loop reauthentication when post-reauth response is still auth failure", async () => {
      mockRequestPopularitiesWithKwsRetry
        .mockResolvedValueOnce({
          statusCode: 401,
          attempts: 1,
          data: {},
        })
        .mockResolvedValueOnce({
          statusCode: 401,
          attempts: 1,
          data: {},
        });
      jest
        .mocked(asoAuthService.reAuthenticate)
        .mockResolvedValue("refreshed-cookie");

      await expect(
        asoPopularityService.fetchKeywordPopularities(["y"])
      ).rejects.toThrow("Apple Search Ads rejected the session after sign-in");

      expect(asoAuthService.reAuthenticate).toHaveBeenCalledTimes(1);
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledTimes(2);
    });

    it("throws auth-required error without interactive recovery on auth failure response", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 401,
        attempts: 1,
        data: {},
      });

      await expect(
        asoPopularityService.fetchKeywordPopularities(["y"], {
          allowInteractiveAuthRecovery: false,
        })
      ).rejects.toMatchObject({ code: "ASO_AUTH_REAUTH_REQUIRED" });
      expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledTimes(1);
    });

    it("throws contextual KWS error for no-org code after retries are exhausted", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 403,
        attempts: 1,
        data: {
          status: "error",
          error: {
            errors: [
              {
                messageCode: "KWS_NO_ORG_CONTENT_PROVIDERS",
                message: "No org content providers",
              },
            ],
          },
        },
      });

      await expect(
        asoPopularityService.fetchKeywordPopularities(["z"])
      ).rejects.toThrow("No org content providers");
      expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
    });

    it("throws primary app id access error for no-user-owned-apps code without reauth", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 403,
        attempts: 1,
        data: {
          status: "error",
          error: {
            errors: [
              {
                messageCode: "NO_USER_OWNED_APPS_FOUND_CODE",
                message: "No user owned apps found",
              },
            ],
          },
        },
      });

      await expect(
        asoPopularityService.fetchKeywordPopularities(["z"])
      ).rejects.toThrow(
        "Primary App ID 1234567890 is not accessible for this Apple Ads account."
      );
      expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
    });

    it("does not reauthenticate for text-only no-user-owned-apps 403", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 403,
        attempts: 1,
        data: {
          status: "error",
          error: {
            errors: [
              {
                message: "No user owned apps found",
              },
            ],
          },
        },
      });

      await expect(
        asoPopularityService.fetchKeywordPopularities(["z"])
      ).rejects.toThrow(
        "Primary App ID 1234567890 is not accessible for this Apple Ads account."
      );
      expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledTimes(1);
    });

    it("does not fan out a rate-limited batch after retries are exhausted", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 429,
        attempts: 2,
        data: { status: "error", requestID: "req-batch" },
      });
      const keywords = Array.from({ length: 100 }, (_, i) => `term${i}`);
      const result =
        await asoPopularityService.fetchKeywordPopularitiesWithFailures(keywords);

      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledTimes(1);
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledWith(
        keywords,
        "cookie=value",
        expect.any(String),
        expect.objectContaining({ refreshCookieHeader: expect.any(Function) })
      );
      expect(result.popularities).toEqual({});
      expect(result.failedKeywords).toEqual(
        keywords.map((keyword) =>
          expect.objectContaining({
            keyword,
            stage: "popularity",
            statusCode: 429,
            retryable: true,
            attempts: 2,
            requestId: "req-batch",
          })
        )
      );
    });

    it.each([false, true])("surfaces auth required on 503 followed by sign-in (isolation: %s)", async (isolation) => {
      if (isolation) {
        mockRequestPopularitiesWithKwsRetry.mockResolvedValueOnce({
          statusCode: 500,
          attempts: 2,
          data: {},
        });
      }
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 503,
        attempts: 2,
        data: {},
      });
      jest.mocked(asoAuthService.isAppAdsSignInRequired).mockResolvedValue(true);

      await expect(
        asoPopularityService.fetchKeywordPopularitiesWithFailures(["a", "b"], {
          allowInteractiveAuthRecovery: false,
        })
      ).rejects.toMatchObject({ code: "ASO_AUTH_REAUTH_REQUIRED" });
      expect(asoAuthService.isAppAdsSignInRequired).toHaveBeenCalledTimes(1);
      expect(asoAuthService.refreshSavedAppAdsSession).not.toHaveBeenCalled();
      expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledTimes(isolation ? 2 : 1);
    });

    it("checks the session once for an exhausted 503 batch and retains the upstream failures", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 503,
        attempts: 2,
        data: {},
      });

      const result = await asoPopularityService.fetchKeywordPopularitiesWithFailures(["a", "b"]);

      expect(result.failedKeywords).toEqual(["a", "b"].map((keyword) =>
        expect.objectContaining({ keyword, statusCode: 503, retryable: true })
      ));
      expect(asoAuthService.isAppAdsSignInRequired).toHaveBeenCalledTimes(1);
      expect(asoAuthService.refreshSavedAppAdsSession).toHaveBeenCalledTimes(1);
      expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
    });

    it.each([200, 503, 401])("retries a 503 with the renewed saved session (HTTP %i)", async (statusCode) => {
      const url = "https://app-ads.apple.com/cm/api/v2/keywords/popularities";
      mockRequestPopularitiesWithKwsRetry
        .mockResolvedValueOnce({ statusCode: 503, attempts: 2, data: {} })
        .mockResolvedValueOnce({
          statusCode,
          attempts: 1,
          data: { status: "success", data: [{ name: "term", popularity: 25 }] },
        });
      jest.mocked(asoAuthService.refreshSavedAppAdsSession).mockResolvedValue("cookie=renewed");
      jest.mocked(asoAuthService.getCookieHeader).mockResolvedValueOnce("cookie=value").mockResolvedValue("cookie=renewed");

      const result = asoPopularityService.fetchKeywordPopularitiesWithFailures(["term"], {
        allowInteractiveAuthRecovery: false,
      });
      if (statusCode === 401) {
        await expect(result).rejects.toMatchObject({ code: "ASO_AUTH_REAUTH_REQUIRED" });
      } else if (statusCode === 503) {
        await expect(result).resolves.toMatchObject({
          popularities: {},
          failedKeywords: [expect.objectContaining({ statusCode: 503 })],
        });
      } else {
        await expect(result).resolves.toEqual({ popularities: { term: 25 }, failedKeywords: [] });
      }

      expect(asoAuthService.refreshSavedAppAdsSession).toHaveBeenCalledWith(url, "cookie=value");
      expect(asoAuthService.reAuthenticate).not.toHaveBeenCalled();
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledTimes(2);
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenLastCalledWith(
        ["term"], "cookie=renewed", expect.any(String), expect.objectContaining({ maxAttempts: 1 })
      );
    });

    it("isolates failed keywords after terminal batch failure", async () => {
      mockRequestPopularitiesWithKwsRetry
        .mockResolvedValueOnce({
          statusCode: 500,
          attempts: 3,
          data: { status: "error" },
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          attempts: 1,
          data: { status: "success", data: [{ name: "good", popularity: 25 }] },
        })
        .mockResolvedValueOnce({
          statusCode: 500,
          attempts: 3,
          data: { status: "error" },
        });

      const result =
        await asoPopularityService.fetchKeywordPopularitiesWithFailures([
          "good",
          "bad",
        ]);

      expect(result.popularities).toEqual({ good: 25 });
      expect(result.failedKeywords).toHaveLength(1);
      expect(result.failedKeywords[0]).toMatchObject({
        keyword: "bad",
        stage: "popularity",
      });
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenNthCalledWith(
        2,
        ["good"],
        "cookie=value",
        expect.any(String),
        expect.objectContaining({ maxAttempts: 1 })
      );
      expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenNthCalledWith(
        3,
        ["bad"],
        "cookie=value",
        expect.any(String),
        expect.objectContaining({ maxAttempts: 1 })
      );
    });

    it.each([
      { statusCode: 429, withDeadline: false },
      { statusCode: 429, withDeadline: true },
      { statusCode: 503, withDeadline: true },
    ])(
      "stops isolation on HTTP $statusCode (deadline: $withDeadline) and keeps earlier successes",
      async ({ statusCode, withDeadline }) => {
        const retryAt = withDeadline ? Date.now() + 120_000 : undefined;
        mockRequestPopularitiesWithKwsRetry
          .mockResolvedValueOnce({
            statusCode: 500,
            attempts: 2,
            data: { status: "error" },
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            attempts: 1,
            data: { status: "success", data: [{ name: "good", popularity: 25 }] },
          })
          .mockResolvedValueOnce({
            statusCode,
            attempts: 1,
            retryAt,
            data: { status: "error" },
          });

        const result = await asoPopularityService.fetchKeywordPopularitiesWithFailures([
          "good",
          "limited",
          "untouched",
        ]);

        expect(mockRequestPopularitiesWithKwsRetry).toHaveBeenCalledTimes(3);
        expect(asoAuthService.isAppAdsSignInRequired).not.toHaveBeenCalled();
        expect(asoAuthService.refreshSavedAppAdsSession).not.toHaveBeenCalled();
        expect(result.popularities).toEqual({ good: 25 });
        expect(result.failedKeywords).toEqual(
          ["limited", "untouched"].map((keyword, index) =>
            expect.objectContaining({
              keyword,
              statusCode,
              retryable: true,
              attempts: index === 0 ? 1 : 0,
              ...(retryAt != null && {
                retryAt,
                message: expect.stringContaining(new Date(retryAt).toISOString()),
              }),
            })
          )
        );
      }
    );

    it("reports malformed success data and fails every unresolved keyword", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 200,
        attempts: 1,
        data: { status: "success", data: undefined },
      });

      const result =
        await asoPopularityService.fetchKeywordPopularitiesWithFailures([
          "one",
          "two",
        ]);

      expect(result.popularities).toEqual({});
      expect(result.failedKeywords.map((entry) => entry.keyword)).toEqual([
        "one",
        "two",
      ]);
      expect(mockReportAppleContractChange).toHaveBeenCalledWith(
        expect.objectContaining({
          driftKind: "popularity_data_not_array",
          recoveryOutcome: "unresolved",
          isTerminal: true,
        })
      );
    });

    it("retains valid popularity items while reporting malformed and missing terms", async () => {
      mockRequestPopularitiesWithKwsRetry.mockResolvedValue({
        statusCode: 200,
        attempts: 1,
        data: {
          status: "success",
          data: [
            { name: "good", popularity: 25 },
            { name: "bad", popularity: "unexpected" as never },
          ],
        },
      });

      const result =
        await asoPopularityService.fetchKeywordPopularitiesWithFailures([
          "good",
          "bad",
        ]);

      expect(result.popularities).toEqual({ good: 25 });
      expect(result.failedKeywords).toEqual([
        expect.objectContaining({
          keyword: "bad",
          reasonCode: "APPLE_CONTRACT_DRIFT",
        }),
      ]);
      expect(mockReportAppleContractChange).toHaveBeenCalledWith(
        expect.objectContaining({
          driftKind: "popularity_item_malformed",
          recoveryOutcome: "unresolved",
          isTerminal: true,
        })
      );
      expect(mockReportAppleContractChange).toHaveBeenCalledTimes(1);
    });
  });
});
