import { jest } from "@jest/globals";
import {
  fetchAppStoreLookupAppDocs,
  getAsoAppDocs,
} from "./aso-app-doc-service";
import { asoAppleGet } from "./aso-apple-client";
import type { AsoCacheRepository } from "./aso-types";
import {
  reportAppleContractChange,
  reportAppleUnexpectedContent,
} from "../../keywords/apple-http-trace";
import { logger } from "../../../utils/logger";

jest.mock("./aso-apple-client", () => ({
  asoAppleGet: jest.fn(),
}));
jest.mock("./aso-keyword-utils", () => ({
  computeAppExpiryIsoForApp: jest.fn(() => "2099-12-31T00:00:00.000Z"),
}));

jest.mock("../../keywords/apple-http-trace", () => ({
  reportAppleContractChange: jest.fn(),
  reportAppleUnexpectedContent: jest.fn(),
}));
jest.mock("../../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const mockedAsoAppleGet = jest.mocked(asoAppleGet);
const mockedReportAppleContractChange = jest.mocked(reportAppleContractChange);
const mockedReportAppleUnexpectedContent = jest.mocked(
  reportAppleUnexpectedContent
);
const mockedLogger = jest.mocked(logger);

function createRepository(
  overrides: Partial<AsoCacheRepository> = {}
): AsoCacheRepository {
  return {
    getByKeywords: jest.fn(async () => ({
      hits: [],
      misses: [],
    })) as unknown as AsoCacheRepository["getByKeywords"],
    upsertMany: jest.fn(
      async () => []
    ) as unknown as AsoCacheRepository["upsertMany"],
    ...overrides,
  };
}

describe("aso-app-doc-service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedAsoAppleGet.mockReset();
  });

  it("routes known Arcade apps directly to country-specific iTunes lookup", async () => {
    mockedAsoAppleGet.mockResolvedValueOnce({
      data: {
        results: [
          {
            trackId: 1182476302,
            kind: "software",
            trackName: "Skate City",
            sellerName: "Snowman",
            averageUserRating: 4.83985,
            userRatingCount: 47854,
            releaseDate: "2019-09-19T07:00:00Z",
            currentVersionReleaseDate: "2026-10-29T00:30:05Z",
            artworkUrl512: "https://example.com/skate-city.png",
          },
        ],
      },
    } as never);

    await expect(
      fetchAppStoreLookupAppDocs({
        country: "us",
        appIds: ["1182476302", "1182476302"],
        arcadeAppIds: ["1182476302"],
      })
    ).resolves.toEqual([
      expect.objectContaining({
        appId: "1182476302",
        country: "US",
        isArcade: true,
        name: "Skate City",
        publisherName: "Snowman",
        averageUserRating: 4.83985,
        userRatingCount: 47854,
        releaseDate: "2019-09-19T07:00:00Z",
        currentVersionReleaseDate: "2026-10-29T00:30:05Z",
        iconArtwork: { url: "https://example.com/skate-city.png" },
      }),
    ]);
    expect(mockedAsoAppleGet).toHaveBeenCalledTimes(1);
    expect(mockedAsoAppleGet).toHaveBeenCalledWith(
      "https://itunes.apple.com/lookup",
      expect.objectContaining({
        params: { id: "1182476302", country: "us", entity: "software" },
      })
    );
    expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
  });

  it.each(["empty", "error", "incomplete"])(
    "never falls back to App Store lookup when Arcade iTunes lookup is %s",
    async (outcome) => {
      if (outcome === "error") {
        mockedAsoAppleGet.mockRejectedValueOnce(
          new Error("lookup unavailable")
        );
      } else {
        mockedAsoAppleGet.mockResolvedValueOnce({
          data: {
            results:
              outcome === "empty"
                ? []
                : [
                    {
                      trackId: 1182476302,
                      kind: "software",
                      trackName: "Skate City",
                    },
                  ],
          },
        } as never);
      }
      const result = await fetchAppStoreLookupAppDocs({
        country: "US",
        appIds: ["1182476302"],
        arcadeAppIds: ["1182476302"],
      });
      expect(result).toHaveLength(outcome === "incomplete" ? 1 : 0);
      expect(mockedAsoAppleGet).toHaveBeenCalledTimes(1);
      expect(mockedAsoAppleGet.mock.calls[0][0]).toBe(
        "https://itunes.apple.com/lookup"
      );
    }
  );

  it("keeps mixed-batch order and reports drift against the regular app", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({ status: 200, data: {} } as never)
      .mockResolvedValueOnce({
        data: {
          results: [
            {
              trackId: 42,
              kind: "software",
              trackName: "Regular",
              releaseDate: "2024-01-01",
              currentVersionReleaseDate: "2025-01-01",
            },
            {
              trackId: 1182476302,
              kind: "software",
              trackName: "Skate City",
              releaseDate: "2019-09-19",
              currentVersionReleaseDate: "2026-10-29",
            },
          ],
        },
      } as never);
    const result = await fetchAppStoreLookupAppDocs({
      country: "US",
      appIds: ["1182476302", "42"],
      arcadeAppIds: ["1182476302"],
    });
    expect(result.map((doc) => doc.appId)).toEqual(["1182476302", "42"]);
    expect(mockedAsoAppleGet).toHaveBeenCalledTimes(2);
    expect(mockedAsoAppleGet.mock.calls[0][0]).toBe(
      "https://apps.apple.com/app/id42"
    );
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ appId: "42" }),
        recoveryOutcome: "recovered",
      })
    );
  });

  it("rejects a redirected wrong app and retains iTunes fallback", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        status: 200,
        request: {
          res: { responseUrl: "https://apps.apple.com/us/app/wrong/id999" },
        },
        data: {
          storePlatformData: {
            "product-dv": {
              results: {
                "123": {
                  id: "123",
                  name: "Wrong response",
                  releaseDate: "2025-01-01",
                },
              },
            },
          },
        },
      } as never)
      .mockResolvedValueOnce({
        data: {
          results: [
            {
              trackId: 123,
              wrapperType: "software",
              trackName: "Correct fallback",
              releaseDate: "2024-01-01",
              currentVersionReleaseDate: "2025-01-01",
            },
          ],
        },
      } as never);
    await expect(
      fetchAppStoreLookupAppDocs({ country: "US", appIds: ["123"] })
    ).resolves.toEqual([
      expect.objectContaining({ appId: "123", name: "Correct fallback" }),
    ]);
    expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
    expect(mockedReportAppleUnexpectedContent).toHaveBeenCalledTimes(1);
    expect(mockedReportAppleUnexpectedContent).toHaveBeenCalledWith(
      expect.objectContaining({
        recoveryOutcome: "recovered",
        fallbackSource: "itunes.lookup",
        context: expect.objectContaining({
          requestedUrl: "https://apps.apple.com/app/id123",
          finalUrl: "https://apps.apple.com/us/app/wrong/id999",
          canonicalUrl: null,
        }),
      })
    );
  });

  it("maps apps.apple.com payload into app docs and skips missing payloads", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: {
          storePlatformData: {
            "product-dv": {
              results: {
                "1": {
                  id: "1",
                  name: "One",
                  subtitle: "Sub",
                  artistName: "Acme Publisher",
                  releaseDate: "2025-01-01",
                  userRating: { value: 4.5, ratingCount: 100 },
                  artwork: { url: "https://cdn/icon.png" },
                },
              },
            },
          },
          pageData: {
            versionHistory: [{ releaseDate: "2025-01-05T00:00:00Z" }],
          },
        },
      } as never)
      .mockResolvedValueOnce({ data: {} } as never);

    const result = await fetchAppStoreLookupAppDocs({
      country: "US",
      appIds: ["1", "2"],
    });

    expect(result).toEqual([
      {
        appId: "1",
        country: "US",
        name: "One",
        subtitle: "Sub",
        publisherName: "Acme Publisher",
        averageUserRating: 4.5,
        userRatingCount: 100,
        releaseDate: "2025-01-01",
        currentVersionReleaseDate: "2025-01-05T00:00:00Z",
        iconArtwork: { url: "https://cdn/icon.png" },
      },
    ]);
    expect(mockedAsoAppleGet).toHaveBeenNthCalledWith(
      1,
      "https://apps.apple.com/app/id1",
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-Apple-Store-Front": "143441-1,29",
        }),
      })
    );
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "apple-appstore",
        operation: "appstore.app-lookup",
      })
    );
    expect(mockedLogger.debug).toHaveBeenCalledWith(
      "[aso-app-lookup] lookup batch summary",
      expect.objectContaining({
        country: "US",
        requestedCount: 2,
        parsedCount: 1,
        skippedCount: 1,
      })
    );
  });

  it("leaves ratings unknown when the product payload has no userRating", async () => {
    mockedAsoAppleGet.mockResolvedValueOnce({
      data: {
        storePlatformData: {
          "product-dv": {
            results: {
              "389715382": {
                id: "389715382",
                name: "Pitch Gauge",
                releaseDate: "2010-09-03",
              },
            },
          },
        },
        pageData: {
          versionHistory: [{ releaseDate: "2021-01-29T15:41:22Z" }],
        },
      },
    } as never);

    const [doc] = await fetchAppStoreLookupAppDocs({
      country: "US",
      appIds: ["389715382"],
    });

    expect(doc.averageUserRating).toBeUndefined();
    expect(doc.userRatingCount).toBeUndefined();
  });

  it("keeps an explicit zero rating from the product payload", async () => {
    mockedAsoAppleGet.mockResolvedValueOnce({
      data: {
        storePlatformData: {
          "product-dv": {
            results: {
              "7": {
                id: "7",
                name: "Brand New",
                releaseDate: "2026-12-01",
                userRating: { value: 0, ratingCount: 0 },
              },
            },
          },
        },
        pageData: {
          versionHistory: [{ releaseDate: "2026-12-01T00:00:00Z" }],
        },
      },
    } as never);

    const [doc] = await fetchAppStoreLookupAppDocs({
      country: "US",
      appIds: ["7"],
    });

    expect(doc.averageUserRating).toBe(0);
    expect(doc.userRatingCount).toBe(0);
  });

  it("fills unknown ratings from the itunes fallback and keeps them unknown when it lacks them too", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: {
          storePlatformData: {
            "product-dv": {
              results: {
                "11": { id: "11", name: "Missing Everything" },
              },
            },
          },
          pageData: { versionHistory: [] },
        },
      } as never)
      .mockResolvedValueOnce({
        data: {
          storePlatformData: {
            "product-dv": {
              results: {
                "12": { id: "12", name: "Fallback Lacks Ratings" },
              },
            },
          },
          pageData: { versionHistory: [] },
        },
      } as never)
      .mockResolvedValueOnce({
        data: {
          resultCount: 2,
          results: [
            {
              trackId: 11,
              wrapperType: "software",
              trackName: "Missing Everything",
              averageUserRating: 3.8,
              userRatingCount: 266,
              releaseDate: "2010-09-03T07:00:00Z",
              currentVersionReleaseDate: "2021-01-29T15:41:22Z",
            },
            {
              trackId: 12,
              wrapperType: "software",
              trackName: "Fallback Lacks Ratings",
              releaseDate: "2013-12-18T23:12:52Z",
              currentVersionReleaseDate: "2015-07-10T23:55:01Z",
            },
          ],
        },
      } as never);

    const result = await fetchAppStoreLookupAppDocs({
      country: "US",
      appIds: ["11", "12"],
    });

    expect(result.find((doc) => doc.appId === "11")).toEqual(
      expect.objectContaining({ averageUserRating: 3.8, userRatingCount: 266 })
    );
    const lacking = result.find((doc) => doc.appId === "12");
    expect(lacking?.averageUserRating).toBeUndefined();
    expect(lacking?.userRatingCount).toBeUndefined();
  });

  it("fills missing date fields from itunes lookup fallback", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: {
          storePlatformData: {
            "product-dv": {
              results: {
                "10": {
                  id: "10",
                  name: "Lookup Missing Dates",
                  userRating: { value: 4.2, ratingCount: 99 },
                },
              },
            },
          },
          pageData: {
            versionHistory: [],
          },
        },
      } as never)
      .mockResolvedValueOnce({
        data: {
          resultCount: 1,
          results: [
            {
              trackId: 10,
              wrapperType: "software",
              trackName: "Lookup Missing Dates",
              sellerName: "Fallback Seller",
              releaseDate: "2024-01-01T00:00:00Z",
              currentVersionReleaseDate: "2025-01-01T00:00:00Z",
            },
          ],
        },
      } as never);

    const result = await fetchAppStoreLookupAppDocs({
      country: "US",
      appIds: ["10"],
    });

    expect(result).toEqual([
      expect.objectContaining({
        appId: "10",
        country: "US",
        name: "Lookup Missing Dates",
        releaseDate: "2024-01-01T00:00:00Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00Z",
      }),
    ]);
    expect(mockedAsoAppleGet).toHaveBeenNthCalledWith(
      2,
      "https://itunes.apple.com/lookup",
      expect.objectContaining({
        operation: "itunes.lookup",
        params: expect.objectContaining({
          id: "10",
          country: "us",
          entity: "software",
        }),
      })
    );
  });

  it.each([
    [
      "item-not-available plist",
      `<?xml version="1.0"?><plist><dict><key>dialogId</key><string>itemNotAvailable</string></dict></plist>`,
      200,
    ],
    [
      "unsupported product page",
      { pageData: { componentName: "unsupported_product_page" } },
      200,
    ],
    ["not found", "", 404],
  ])(
    "treats %s as an expected unavailable app result",
    async (_name, data, status) => {
      mockedAsoAppleGet
        .mockResolvedValueOnce({ data, status } as never)
        .mockResolvedValueOnce({ data: { results: [] } } as never);

      await expect(
        fetchAppStoreLookupAppDocs({ country: "US", appIds: ["404"] })
      ).resolves.toEqual([]);

      expect(mockedAsoAppleGet).toHaveBeenCalledTimes(2);
      expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
    }
  );

  it("recovers an unclassified Arcade app after an unavailable primary response", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        status: 200,
        data: "<plist><dict><key>dialogId</key><string>itemNotAvailable</string></dict></plist>",
      } as never)
      .mockResolvedValueOnce({
        data: {
          results: [
            {
              trackId: 1182476302,
              kind: "software",
              trackName: "Skate City",
              releaseDate: "2019-09-19T07:00:00Z",
              currentVersionReleaseDate: "2026-10-29T00:30:05Z",
            },
          ],
        },
      } as never);
    await expect(
      fetchAppStoreLookupAppDocs({ country: "US", appIds: ["1182476302"] })
    ).resolves.toEqual([
      expect.objectContaining({
        appId: "1182476302",
        releaseDate: "2019-09-19T07:00:00Z",
        currentVersionReleaseDate: "2026-10-29T00:30:05Z",
      }),
    ]);
    expect(mockedAsoAppleGet).toHaveBeenCalledTimes(2);
    expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
  });

  it("reports malformed app lookup as recovered after iTunes fallback", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({ data: {}, status: 200 } as never)
      .mockResolvedValueOnce({
        data: {
          resultCount: 1,
          results: [
            {
              trackId: 42,
              wrapperType: "software",
              trackName: "Fallback App",
              sellerName: "Fallback Seller",
              releaseDate: "2024-01-01T00:00:00Z",
              currentVersionReleaseDate: "2025-01-01T00:00:00Z",
            },
          ],
        },
      } as never);

    await expect(
      fetchAppStoreLookupAppDocs({ country: "US", appIds: ["42"] })
    ).resolves.toEqual([expect.objectContaining({ appId: "42" })]);

    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        driftKind: "app_lookup_product_payload_missing",
        recoveryOutcome: "recovered",
        fallbackSource: "itunes.lookup",
        isTerminal: false,
      })
    );
  });

  it("returns cached docs first, fetches missing docs, and persists them", async () => {
    const repository = createRepository({
      getAppDocs: jest.fn(async () => [
        {
          appId: "1",
          country: "US",
          name: "Cached",
          averageUserRating: 4,
          userRatingCount: 10,
          releaseDate: "2024-01-01",
          currentVersionReleaseDate: "2025-01-01",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      ]) as unknown as AsoCacheRepository["getAppDocs"],
    });
    mockedAsoAppleGet.mockResolvedValue({
      data: {
        storePlatformData: {
          "product-dv": {
            results: {
              "2": {
                id: "2",
                name: "Fetched",
                subtitle: "Fetched subtitle",
                releaseDate: "2025-01-01",
                userRating: { value: 3.5, ratingCount: 50 },
              },
            },
          },
        },
        pageData: {
          versionHistory: [{ releaseDate: "2025-01-02T00:00:00Z" }],
        },
      },
    } as never);

    const result = await getAsoAppDocs({
      country: "us",
      appIds: ["1", "2", "2", " "],
      repository,
    });

    expect(repository.getAppDocs).toHaveBeenCalledWith({
      country: "US",
      appIds: ["1", "2"],
    });
    expect(repository.upsertMany).toHaveBeenCalledWith({
      country: "US",
      items: [],
      appDocs: [
        expect.objectContaining({
          appId: "2",
          country: "US",
          name: "Fetched",
          expiresAt: "2099-12-31T00:00:00.000Z",
        }),
      ],
    });
    expect(result).toEqual([
      expect.objectContaining({ appId: "1", country: "US", name: "Cached" }),
      expect.objectContaining({ appId: "2", country: "US", name: "Fetched" }),
    ]);
  });

  it("refreshes expired cached docs while reusing fresh docs", async () => {
    const repository = createRepository({
      getAppDocs: jest.fn(async () => [
        {
          appId: "1",
          country: "US",
          name: "Fresh Cached",
          averageUserRating: 4.1,
          userRatingCount: 100,
          releaseDate: "2024-01-01",
          currentVersionReleaseDate: "2025-01-01",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
        {
          appId: "2",
          country: "US",
          name: "Stale Cached",
          averageUserRating: 4.2,
          userRatingCount: 200,
          releaseDate: "2024-01-01",
          currentVersionReleaseDate: "2025-01-01",
          iconArtwork: { url: "https://example.com/old.png" },
          expiresAt: "2020-01-01T00:00:00.000Z",
        },
      ]) as unknown as AsoCacheRepository["getAppDocs"],
    });
    mockedAsoAppleGet.mockResolvedValueOnce({
      data: {
        storePlatformData: {
          "product-dv": {
            results: {
              "2": {
                id: "2",
                name: "Current Name",
                releaseDate: "2024-01-01",
                artwork: { url: "https://example.com/current.png" },
              },
            },
          },
        },
        pageData: {
          versionHistory: [{ releaseDate: "2025-01-01" }],
        },
      },
    } as never);

    const result = await getAsoAppDocs({
      country: "US",
      appIds: ["1", "2"],
      repository,
    });

    expect(mockedAsoAppleGet).toHaveBeenCalledTimes(1);
    expect(mockedAsoAppleGet).toHaveBeenCalledWith(
      "https://apps.apple.com/app/id2",
      expect.any(Object)
    );
    expect(result).toEqual([
      expect.objectContaining({ appId: "1", name: "Fresh Cached" }),
      expect.objectContaining({
        appId: "2",
        name: "Current Name",
        iconArtwork: { url: "https://example.com/current.png" },
      }),
    ]);
    expect(repository.upsertMany).toHaveBeenCalledWith({
      country: "US",
      items: [],
      appDocs: [expect.objectContaining({ appId: "2", name: "Current Name" })],
    });
  });

  it("bypasses cache and refetches all requested docs when forceLookup is true", async () => {
    const repository = createRepository({
      getAppDocs: jest.fn(async () => [
        {
          appId: "1",
          country: "US",
          name: "Cached",
          averageUserRating: 4.1,
          userRatingCount: 100,
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      ]) as unknown as AsoCacheRepository["getAppDocs"],
    });
    mockedAsoAppleGet.mockResolvedValueOnce({
      data: {
        storePlatformData: {
          "product-dv": {
            results: {
              "1": {
                id: "1",
                name: "Fetched Fresh",
                releaseDate: "2025-02-01",
                userRating: { value: 4.9, ratingCount: 200 },
              },
            },
          },
        },
        pageData: {
          versionHistory: [{ releaseDate: "2025-02-02T00:00:00Z" }],
        },
      },
    } as never);

    const result = await getAsoAppDocs({
      country: "US",
      appIds: ["1"],
      forceLookup: true,
      repository,
    });

    expect(repository.getAppDocs).not.toHaveBeenCalled();
    expect(mockedAsoAppleGet).toHaveBeenCalledWith(
      "https://apps.apple.com/app/id1",
      expect.any(Object)
    );
    expect(repository.upsertMany).toHaveBeenCalledWith({
      country: "US",
      items: [],
      appDocs: [
        expect.objectContaining({
          appId: "1",
          name: "Fetched Fresh",
          userRatingCount: 200,
        }),
      ],
    });
    expect(result).toEqual([
      expect.objectContaining({
        appId: "1",
        name: "Fetched Fresh",
        userRatingCount: 200,
      }),
    ]);
  });

  it("does not set expiresAt when fetched app doc is missing date fields", async () => {
    const repository = createRepository({
      getAppDocs: jest.fn(
        async () => []
      ) as unknown as AsoCacheRepository["getAppDocs"],
    });
    mockedAsoAppleGet.mockResolvedValue({
      data: {
        storePlatformData: {
          "product-dv": {
            results: {
              "3": {
                id: "3",
                name: "Fetched Missing Dates",
                subtitle: "No dates payload",
                userRating: { value: 4.1, ratingCount: 20 },
              },
            },
          },
        },
        pageData: {
          versionHistory: [],
        },
      },
    } as never);

    const result = await getAsoAppDocs({
      country: "US",
      appIds: ["3"],
      repository,
    });

    expect(repository.upsertMany).toHaveBeenCalledWith({
      country: "US",
      items: [],
      appDocs: [
        expect.objectContaining({
          appId: "3",
          expiresAt: undefined,
          releaseDate: null,
          currentVersionReleaseDate: null,
        }),
      ],
    });
    expect(result).toEqual([
      expect.objectContaining({
        appId: "3",
        expiresAt: undefined,
        releaseDate: null,
        currentVersionReleaseDate: null,
      }),
    ]);
  });

  it("returns empty when repository does not support app docs", async () => {
    const repository = createRepository();

    const result = await getAsoAppDocs({
      country: "US",
      appIds: ["1"],
      repository,
    });

    expect(result).toEqual([]);
    expect(mockedAsoAppleGet).not.toHaveBeenCalled();
  });

  it("throws for non-US country", async () => {
    const repository = createRepository({
      getAppDocs: jest.fn(
        async () => []
      ) as unknown as AsoCacheRepository["getAppDocs"],
    });

    await expect(
      getAsoAppDocs({
        country: "TR",
        appIds: ["1"],
        repository,
      })
    ).rejects.toThrow("Only US is supported for now");
  });
});
