import { jest } from "@jest/globals";
import {
  __resetIncompleteTopDocLookupCooldownForTests,
  enrichKeyword,
  refreshKeywordOrder,
} from "./aso-enrichment-service";
import { asoAppleGet } from "./aso-apple-client";
import { fetchAppStoreLookupAppDocs } from "./aso-app-doc-service";
import { fetchAppStoreAdditionalLocalizations } from "./aso-app-store-details";
import { AppleRetryCooldownError } from "../../runtime/apple-retry-cooldown";
import { logger } from "../../../utils/logger";
import {
  reportAppleContractChange,
  reportAppleUnexpectedContent,
} from "../../keywords/apple-http-trace";

jest.mock("./aso-apple-client", () => ({
  asoAppleGet: jest.fn(),
}));

jest.mock("./aso-app-doc-service", () => ({
  fetchAppStoreLookupAppDocs: jest.fn(),
}));

jest.mock("./aso-app-store-details", () => ({
  fetchAppStoreLocalizedAppData: jest.fn(),
  fetchAppStoreAdditionalLocalizations: jest.fn(),
}));

jest.mock("./aso-keyword-utils", () => ({
  normalizeKeyword: jest.fn((value: string) => value.trim().toLowerCase()),
  normalizeTextForKeywordMatch: jest.fn((value: string) =>
    value.toLowerCase().trim()
  ),
  computeAppExpiryIsoForApp: jest.fn(() => "2099-01-01T00:00:00.000Z"),
}));
jest.mock("../../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));
jest.mock("../../keywords/apple-http-trace", () => ({
  reportAppleContractChange: jest.fn(),
  reportAppleUnexpectedContent: jest.fn(),
}));

const mockedAsoAppleGet = jest.mocked(asoAppleGet);
const mockedFetchAppStoreLookupAppDocs = jest.mocked(
  fetchAppStoreLookupAppDocs
);
const mockedFetchAppStoreAdditionalLocalizations = jest.mocked(
  fetchAppStoreAdditionalLocalizations
);
const mockedLogger = jest.mocked(logger);
const mockedReportAppleContractChange = jest.mocked(reportAppleContractChange);
const mockedReportAppleUnexpectedContent = jest.mocked(
  reportAppleUnexpectedContent
);

function buildSearchHtml(): string {
  return buildSearchHtmlForIds(["1", "2", "3", "4", "5"]);
}

describe("Arcade search routing", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedAsoAppleGet.mockReset();
    mockedFetchAppStoreLookupAppDocs.mockReset();
    mockedFetchAppStoreAdditionalLocalizations.mockResolvedValue({});
    __resetIncompleteTopDocLookupCooldownForTests();
  });

  it.each([
    [{ offerDisplayProperties: { offerType: "arcadeApp" } }, true],
    [{ buttonAction: { purchaseConfiguration: { isArcadeApp: true } } }, true],
    [
      {
        buttonAction: {
          defaultAction: { purchaseConfiguration: { isArcadeApp: true } },
        },
      },
      true,
    ],
    [{ offerDisplayProperties: { offerType: "app" } }, false],
    [
      { buttonAction: { purchaseConfiguration: { isArcadeApp: false } } },
      false,
    ],
    [{}, undefined],
  ])(
    "preserves Arcade classification from search lockup %j",
    async (lockup, expected) => {
      mockedAsoAppleGet.mockResolvedValueOnce({
        data: buildSearchHtmlForIds(["1182476302"], [], {
          lockupOverridesById: { "1182476302": lockup },
        }),
      } as never);
      const result = await refreshKeywordOrder({
        country: "US",
        keyword: "skateboard simulator",
      });
      expect(result.appDocs[0].isArcade).toBe(expected);
      expect(mockedFetchAppStoreLookupAppDocs).not.toHaveBeenCalled();
    }
  );

  it("retains the search routing hint and subtitle through missing-date recovery", async () => {
    const arcadeId = "1182476302";
    const ids = ["1", "2", "3", arcadeId, "5"];
    const searchHtml = buildSearchHtmlForIds(ids, [], {
      lockupOverridesById: {
        [arcadeId]: {
          title: "Skate City",
          subtitle: "Your perfect ride, worldwide.",
          offerDisplayProperties: { offerType: "arcadeApp" },
        },
      },
    });
    const actualLookup = jest.requireActual<
      typeof import("./aso-app-doc-service")
    >("./aso-app-doc-service");
    mockedFetchAppStoreLookupAppDocs.mockImplementation(
      actualLookup.fetchAppStoreLookupAppDocs
    );
    let itunesRequests = 0;
    mockedAsoAppleGet.mockImplementation(async (url) => {
      if (url.includes("/iphone/search")) return { data: searchHtml } as never;
      if (url === "https://itunes.apple.com/lookup") {
        itunesRequests += 1;
        return {
          data: {
            results:
              itunesRequests === 1
                ? []
                : [
                    {
                      trackId: Number(arcadeId),
                      kind: "software",
                      trackName: "Skate City",
                      averageUserRating: 4.83985,
                      userRatingCount: 47854,
                      releaseDate: "2019-09-19T07:00:00Z",
                      currentVersionReleaseDate: "2026-10-29T00:30:05Z",
                    },
                  ],
          },
        } as never;
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const cached = buildCompleteCachedTopDocs(
      ids.filter((id) => id !== arcadeId)
    );
    const result = await enrichKeyword(
      {
        country: "US",
        keyword: "skateboard simulator",
        popularity: 20,
      },
      {
        getAppDocs: async (appIds) =>
          cached.filter((doc) => appIds.includes(doc.appId)),
      }
    );

    expect(mockedFetchAppStoreLookupAppDocs).toHaveBeenCalledTimes(2);
    expect(mockedAsoAppleGet.mock.calls.map(([url]) => url)).toEqual([
      expect.stringContaining("/iphone/search"),
      "https://itunes.apple.com/lookup",
      "https://itunes.apple.com/lookup",
    ]);
    for (const [params] of mockedFetchAppStoreLookupAppDocs.mock.calls) {
      expect(params).toMatchObject({
        country: "US",
        appIds: [arcadeId],
        arcadeAppIds: [arcadeId],
      });
    }
    expect(result.appDocs.find((doc) => doc.appId === arcadeId)).toEqual(
      expect.objectContaining({
        isArcade: true,
        subtitle: "Your perfect ride, worldwide.",
        releaseDate: "2019-09-19T07:00:00Z",
        currentVersionReleaseDate: "2026-10-29T00:30:05Z",
        userRatingCount: 47854,
      })
    );
    expect(result.difficultyScore).toBeGreaterThan(0);
  });
});

describe("unexpected App Store search content", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([true, false])(
    "reports wrong-page identity with fallback recovered=%s",
    async (recovered) => {
      mockedAsoAppleGet.mockResolvedValueOnce({
        status: 200,
        request: {
          res: {
            responseUrl:
              "https://apps.apple.com/us/iphone/search?term=ai+book+reader",
          },
        },
        data: `<html lang="zh-Hans-CN"><title>Today</title>
        <link rel="canonical" href="https://apps.apple.com/cn/iphone/today">${buildSearchHtml()}</html>`,
      } as never);
      if (recovered) {
        mockedAsoAppleGet.mockResolvedValueOnce({
          data: {
            pageData: {
              bubbles: [{ name: "software", results: [{ id: "42" }] }],
            },
          },
        } as never);
      } else {
        mockedAsoAppleGet.mockRejectedValueOnce(
          new Error("Fallback unavailable")
        );
      }
      const result = await refreshKeywordOrder({
        keyword: "ai book reader",
        country: "US",
      });
      expect(result.appDocs).toEqual([]);
      expect(result.orderedAppIds).toEqual(recovered ? ["42"] : null);
      expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
      expect(mockedReportAppleUnexpectedContent).toHaveBeenCalledTimes(1);
      expect(mockedReportAppleUnexpectedContent).toHaveBeenCalledWith(
        expect.objectContaining({
          recoveryOutcome: recovered ? "recovered" : "unresolved",
          isTerminal: !recovered,
          context: expect.objectContaining({
            requestedUrl:
              "https://apps.apple.com/us/iphone/search?term=ai+book+reader",
            finalUrl:
              "https://apps.apple.com/us/iphone/search?term=ai+book+reader",
            canonicalUrl: "https://apps.apple.com/cn/iphone/today",
            payloadSummary: expect.objectContaining({
              title: "Today",
              htmlLanguage: "zh-Hans-CN",
            }),
          }),
        })
      );
    }
  );
});

function buildSearchHtmlForIds(
  ids: string[],
  tailIds: string[] = [],
  options?: {
    developerNamesById?: Record<string, string>;
    ratingCountById?: Record<string, string | number>;
    kindsById?: Record<string, string>;
    resultTypesById?: Record<string, string>;
    includeNextPage?: boolean;
    shelfContentType?: string;
    lockupOverridesById?: Record<string, Record<string, unknown>>;
  }
): string {
  const items = ids.map((id, index) => ({
    $kind: options?.kindsById?.[id] ?? "AppSearchResult",
    resultType: options?.resultTypesById?.[id] ?? "content",
    lockup: {
      adamId: id,
      title: `App ${id}`,
      subtitle: `Sub ${id}`,
      rating: Math.max(1, 4.9 - index * 0.1),
      ratingCount: String(
        options?.ratingCountById?.[id] ?? `${(index + 1) * 1000}`
      ),
      ...(options?.developerNamesById?.[id]
        ? { developerName: options.developerNamesById[id] }
        : {}),
      ...options?.lockupOverridesById?.[id],
    },
  }));
  return `<html><body><script id="serialized-server-data">${JSON.stringify({
    data: [
      {
        data: {
          shelves: [
            {
              contentType: options?.shelfContentType ?? "searchResult",
              items,
            },
          ],
          ...(options?.includeNextPage === false
            ? {}
            : {
                nextPage: {
                  results: tailIds.map((id) => ({ id, type: "apps" })),
                },
              }),
        },
      },
    ],
  })}</script></body></html>`;
}

function buildCompleteCachedTopDocs(
  ids: string[],
  options?: {
    publisherNamesById?: Record<string, string>;
  }
) {
  return ids.map((appId, index) => ({
    appId,
    country: "US",
    name: `Cached ${appId}`,
    averageUserRating: 4.8 - index * 0.1,
    userRatingCount: (index + 1) * 1000,
    releaseDate: "2024-01-01T00:00:00.000Z",
    currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    ...(options?.publisherNamesById?.[appId]
      ? { publisherName: options.publisherNamesById[appId] }
      : {}),
  }));
}

describe("aso-enrichment-service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetIncompleteTopDocLookupCooldownForTests();
    mockedFetchAppStoreAdditionalLocalizations.mockResolvedValue({});
  });

  it("logs source and result summaries for order refresh", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3"]),
    } as never);

    const result = await refreshKeywordOrder({
      keyword: "word game",
      country: "US",
    });

    expect(result.appCount).toBe(3);
    expect(mockedLogger.debug).toHaveBeenCalledWith(
      "[aso-enrichment] order source",
      expect.objectContaining({
        keyword: "word game",
        country: "US",
        mode: "search-page",
      })
    );
    expect(mockedLogger.debug).toHaveBeenCalledWith(
      "[aso-enrichment] order result",
      expect.objectContaining({
        keyword: "word game",
        country: "US",
        mode: "search-page",
        appCount: 3,
      })
    );
  });

  it("extends the authoritative primary order with unseen MZSearch ids", async () => {
    const primaryIds = Array.from({ length: 12 }, (_, index) => `${index + 1}`);
    const mzSearchIds = [
      "2",
      "1",
      ...primaryIds.slice(2),
      "13",
      "14",
      "15",
      "16",
      "6743622661",
      "18",
      "19",
      "20",
    ];
    const expectedIds = [
      ...primaryIds,
      ...mzSearchIds.slice(primaryIds.length),
    ];
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: buildSearchHtmlForIds(primaryIds, [], {
          includeNextPage: false,
        }),
      } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: mzSearchIds.map((id) => ({ id })),
              },
            ],
          },
        },
      } as never);

    const result = await refreshKeywordOrder({
      keyword: "dust remover",
      country: "US",
    });

    expect(result.appCount).toBe(20);
    expect(result.orderedAppIds).toEqual(expectedIds);
    expect(result.orderedAppIds?.slice(0, primaryIds.length)).toEqual(
      primaryIds
    );
    expect(result.orderedAppIds?.indexOf("6743622661")).toBe(16);
    expect(result.appDocs).toHaveLength(12);
    expect(result.appDocs[0]).toEqual(
      expect.objectContaining({ appId: "1", name: "App 1" })
    );
    expect(mockedAsoAppleGet).toHaveBeenNthCalledWith(
      2,
      "https://search.itunes.apple.com/WebObjects/MZSearch.woa/wa/search",
      expect.objectContaining({
        operation: "mzsearch.keyword-order",
        params: {
          clientApplication: "Software",
          term: "dust remover",
        },
      })
    );
    expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
  });

  it("does not allow the MZSearch count below the primary order length", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: buildSearchHtmlForIds(["html-1", "html-2", "html-3"], [], {
          includeNextPage: false,
        }),
      } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: [{ id: "fallback-1" }],
              },
            ],
          },
        },
      } as never);

    const result = await refreshKeywordOrder({
      keyword: "dust remover",
      country: "US",
    });

    expect(result.appCount).toBe(3);
    expect(result.orderedAppIds).toEqual(["html-1", "html-2", "html-3"]);
  });

  it("treats empty MZSearch as unresolved when the primary response contains apps", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: buildSearchHtmlForIds(["html-1", "html-2"], [], {
          includeNextPage: false,
        }),
      } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [],
          },
        },
      } as never);

    const result = await refreshKeywordOrder({
      keyword: "dust remover",
      country: "US",
    });

    expect(result.appCount).toBeNull();
    expect(result.orderedAppIds).toEqual(["html-1", "html-2"]);
    expect(result.appDocs).toEqual([
      expect.objectContaining({ appId: "html-1" }),
      expect.objectContaining({ appId: "html-2" }),
    ]);
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "mzsearch.keyword-order",
        actualSignal: "primaryOrderedAppIds=2 primaryAppDocs=2 mzSearchIds=0",
        driftKind: "mzsearch_empty_contradicts_primary",
        recoveryOutcome: "unresolved",
        isTerminal: true,
      })
    );
  });

  it("accepts a structurally valid empty primary search without fallback", async () => {
    mockedAsoAppleGet.mockResolvedValueOnce({
      data: buildSearchHtmlForIds([]),
    } as never);

    const result = await refreshKeywordOrder({
      keyword: "no results",
      country: "US",
    });

    expect(result).toEqual({
      keyword: "no results",
      normalizedKeyword: "no results",
      appCount: 0,
      orderedAppIds: [],
      appDocs: [],
    });
    expect(mockedAsoAppleGet).toHaveBeenCalledTimes(1);
    expect(mockedReportAppleContractChange).not.toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "mzsearch.keyword-order",
      })
    );
  });

  it("counts an app-event once and ignores explicit ads and unsupported rows", async () => {
    const html = `<script id="serialized-server-data">${JSON.stringify({
      data: [
        {
          data: {
            shelves: [
              {
                contentType: "searchResult",
                items: [
                  {
                    $kind: "AppSearchResult",
                    resultType: "content",
                    lockup: { adamId: "app-1", title: "App 1" },
                  },
                  {
                    $kind: "AdSearchResult",
                    resultType: "ad",
                    lockup: { adamId: "paid-ad", title: "Paid Ad" },
                  },
                  {
                    $kind: "EditorialSearchResult",
                    resultType: "editorial",
                  },
                  {
                    $kind: "AppSearchResult",
                    resultType: "futurePromo",
                  },
                  {
                    $kind: "BundleSearchResult",
                    resultType: "content",
                    lockup: {
                      adamId: "mismatched-bundle",
                      title: "Mismatched Bundle",
                    },
                  },
                  {
                    $kind: "FuturePromoSearchResult",
                    resultType: "content",
                    lockup: {
                      adamId: "mismatched-future",
                      title: "Mismatched Future Result",
                    },
                  },
                  {
                    $kind: "AppEventSearchResult",
                    resultType: "content",
                    lockup: {
                      adamId: "mismatched-event",
                      title: "Mismatched Event",
                    },
                  },
                  {
                    $kind: "AppEventSearchResult",
                    resultType: "appEvent",
                    lockup: { adamId: "app-2", title: "App 2" },
                  },
                  {
                    $kind: "BundleSearchResult",
                    resultType: "bundle",
                  },
                ],
              },
            ],
            nextPage: {
              results: [
                { id: "app-2", type: "apps" },
                { id: "app-3", type: "apps" },
              ],
            },
          },
        },
      ],
    })}</script>`;
    mockedAsoAppleGet.mockResolvedValueOnce({
      data: html,
      status: 200,
    } as never);

    const result = await refreshKeywordOrder({
      keyword: "mixed result types",
      country: "US",
    });

    expect(result.appCount).toBe(3);
    expect(result.orderedAppIds).toEqual(["app-1", "app-2", "app-3"]);
    expect(result.appDocs).toEqual([
      expect.objectContaining({ appId: "app-1" }),
      expect.objectContaining({ appId: "app-2" }),
    ]);
    expect(mockedAsoAppleGet).toHaveBeenCalledTimes(1);
    expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
  });

  it("fails enrichment when empty MZSearch cannot corroborate a partial primary count", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: buildSearchHtmlForIds(["html-1", "html-2"], [], {
          includeNextPage: false,
        }),
      } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: [],
              },
            ],
          },
        },
      } as never);

    await expect(
      enrichKeyword({
        keyword: "dust remover",
        country: "US",
        popularity: 50,
      })
    ).rejects.toThrow("Unable to resolve App Store result count");
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "mzsearch.keyword-order",
        driftKind: "mzsearch_empty_contradicts_primary",
      })
    );
  });

  it("uses MZSearch order while retaining primary documents when the primary order is unusable", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: buildSearchHtmlForIds(["2"], [], {
          includeNextPage: false,
          shelfContentType: "featured",
        }),
      } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: [{ id: "1" }, { id: "2" }, { id: "3" }],
              },
            ],
          },
        },
      } as never);

    const result = await refreshKeywordOrder({
      keyword: "dust remover",
      country: "US",
    });

    expect(result.appCount).toBe(3);
    expect(result.orderedAppIds).toEqual(["1", "2", "3"]);
    expect(result.appDocs).toEqual([
      expect.objectContaining({ appId: "2", name: "App 2" }),
    ]);
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "appstore.search-page",
        driftKind: "search_page_search_shelf_missing",
        recoveryOutcome: "recovered",
        fallbackSource: "mzsearch",
        isTerminal: false,
      })
    );
  });

  it("uses MZSearch order when nextPage tail IDs accompany a missing leading shelf", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: buildSearchHtmlForIds(["2"], ["tail-3"], {
          shelfContentType: "featured",
        }),
      } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: [{ id: "1" }, { id: "2" }, { id: "tail-3" }],
              },
            ],
          },
        },
      } as never);

    const result = await refreshKeywordOrder({
      keyword: "tail-only primary",
      country: "US",
    });

    expect(result.appCount).toBe(3);
    expect(result.orderedAppIds).toEqual(["1", "2", "tail-3"]);
    expect(result.appDocs).toEqual([
      expect.objectContaining({ appId: "2", name: "App 2" }),
    ]);
    expect(mockedAsoAppleGet).toHaveBeenCalledTimes(2);
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        driftKind: "search_page_search_shelf_missing",
        recoveryOutcome: "recovered",
        fallbackSource: "mzsearch",
        isTerminal: false,
      })
    );
  });

  it("uses MZSearch order when nextPage tail IDs accompany malformed leading items", async () => {
    const html = `<script id="serialized-server-data">${JSON.stringify({
      data: [
        {
          data: {
            shelves: [{ contentType: "searchResult", items: {} }],
            nextPage: { results: [{ id: "tail-2", type: "apps" }] },
          },
        },
      ],
    })}</script>`;
    mockedAsoAppleGet
      .mockResolvedValueOnce({ data: html, status: 200 } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: [{ id: "1" }, { id: "tail-2" }],
              },
            ],
          },
        },
      } as never);

    const result = await refreshKeywordOrder({
      keyword: "malformed leading order",
      country: "US",
    });

    expect(result.appCount).toBe(2);
    expect(result.orderedAppIds).toEqual(["1", "tail-2"]);
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        driftKind: "search_page_search_items_not_array",
        recoveryOutcome: "recovered",
        fallbackSource: "mzsearch",
        isTerminal: false,
      })
    );
  });

  it("uses MZSearch for the complete result when the primary response has no usable data", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: "<html><body>no serialized data</body></html>",
      } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: [{ id: "1" }, { id: "2" }, { id: "3" }],
              },
            ],
          },
        },
      } as never);

    const result = await refreshKeywordOrder({
      keyword: "dust remover",
      country: "US",
    });

    expect(result).toEqual({
      keyword: "dust remover",
      normalizedKeyword: "dust remover",
      appCount: 3,
      orderedAppIds: ["1", "2", "3"],
      appDocs: [],
    });
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        driftKind: "search_page_serialized_data_missing",
        recoveryOutcome: "recovered",
        fallbackSource: "mzsearch",
        isTerminal: false,
      })
    );
  });

  it.each([
    new AppleRetryCooldownError(429, Date.now() + 120_000),
    Object.assign(new Error("Request failed with status code 429"), {
      response: { status: 429 },
    }),
    Object.assign(new Error("Request failed with status code 503"), {
      response: { status: 503 },
    }),
    Object.assign(new Error("Request timed out"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("Network unavailable"), { code: "ECONNRESET" }),
  ])(
    "does not classify a primary transport failure as contract drift",
    async (error) => {
      mockedAsoAppleGet.mockRejectedValueOnce(error).mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: [{ id: "1" }],
              },
            ],
          },
        },
      } as never);

      await expect(
        refreshKeywordOrder({ keyword: "rate limited", country: "US" })
      ).resolves.toEqual(
        expect.objectContaining({ orderedAppIds: ["1"], appCount: 1 })
      );
      expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
    }
  );

  it("rethrows the final source error when both search sources fail during enrichment", async () => {
    const primaryError = Object.assign(
      new Error("Request failed with status code 429"),
      {
        isAxiosError: true,
        response: { status: 429, data: {} },
      }
    );
    const fallbackError = Object.assign(
      new Error("Request failed with status code 503"),
      {
        isAxiosError: true,
        response: { status: 503, data: {} },
      }
    );
    mockedAsoAppleGet
      .mockRejectedValueOnce(primaryError)
      .mockRejectedValueOnce(fallbackError);

    await expect(
      enrichKeyword({
        keyword: "rate limited",
        country: "US",
        popularity: 50,
      })
    ).rejects.toBe(fallbackError);
    expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
  });

  it("preserves the App Store retry deadline when MZSearch times out", async () => {
    const retryAt = Date.now() + 120_000;
    const primaryError = new AppleRetryCooldownError(429, retryAt);
    const fallbackError = Object.assign(new Error("Request timed out"), {
      code: "ETIMEDOUT",
    });
    mockedAsoAppleGet
      .mockRejectedValueOnce(primaryError)
      .mockRejectedValueOnce(fallbackError);

    await expect(
      enrichKeyword({ keyword: "rate limited", country: "US", popularity: 50 })
    ).rejects.toBe(primaryError);
    expect(mockedAsoAppleGet).toHaveBeenCalledTimes(2);
    expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
  });

  it.each([
    [
      "invalid serialized JSON",
      '<script id="serialized-server-data">not-json</script>',
      "search_page_serialized_json_invalid",
    ],
    [
      "malformed present nextPage",
      `<script id="serialized-server-data">${JSON.stringify({
        data: [
          {
            data: {
              shelves: [{ contentType: "searchResult", items: [] }],
              nextPage: { results: "unexpected" },
            },
          },
        ],
      })}</script>`,
      "search_page_next_page_results_not_array",
    ],
    [
      "malformed lockup",
      `<script id="serialized-server-data">${JSON.stringify({
        data: [
          {
            data: {
              shelves: [
                {
                  contentType: "searchResult",
                  items: [
                    {
                      $kind: "AppSearchResult",
                      resultType: "content",
                      lockup: { title: "Missing id" },
                    },
                  ],
                },
              ],
              nextPage: { results: [] },
            },
          },
        ],
      })}</script>`,
      "search_page_lockup_missing_required_fields",
    ],
    [
      "malformed nextPage app entry",
      `<script id="serialized-server-data">${JSON.stringify({
        data: [
          {
            data: {
              shelves: [{ contentType: "searchResult", items: [] }],
              nextPage: { results: [{ type: "apps" }] },
            },
          },
        ],
      })}</script>`,
      "search_page_next_page_app_id_missing",
    ],
  ])(
    "reports %s while allowing MZSearch recovery",
    async (_name, html, driftKind) => {
      mockedAsoAppleGet
        .mockResolvedValueOnce({ data: html, status: 200 } as never)
        .mockResolvedValueOnce({
          data: {
            pageData: {
              bubbles: [{ name: "software", results: [{ id: "fallback-1" }] }],
            },
          },
          status: 200,
        } as never);

      await refreshKeywordOrder({ keyword: "shape test", country: "US" });

      expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
        expect.objectContaining({
          driftKind,
          recoveryOutcome: "recovered",
          isTerminal: false,
        })
      );
    }
  );

  it("reports malformed MZSearch as terminal drift when fallback is unresolved", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: "<html><body>no serialized data</body></html>",
        status: 200,
      } as never)
      .mockResolvedValueOnce({
        data: { pageData: { bubbles: "unexpected" } },
        status: 200,
      } as never);

    const result = await refreshKeywordOrder({
      keyword: "broken fallback",
      country: "US",
    });

    expect(result.orderedAppIds).toBeNull();
    expect(mockedReportAppleContractChange).toHaveBeenCalledWith(
      expect.objectContaining({
        driftKind: "mzsearch_bubbles_not_array",
        recoveryOutcome: "unresolved",
        isTerminal: true,
      })
    );
  });

  it.each([false, true])("keeps primary ranks if MZSearch fails (retry deadline: %s)", async (rateLimited) => {
    const cooldown = rateLimited ? new AppleRetryCooldownError(429, Date.now() + 60_000) : undefined;
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: buildSearchHtmlForIds(["html-1", "html-2"], [], {
          includeNextPage: false,
        }),
      } as never)
      .mockRejectedValueOnce(cooldown ?? new Error("MZSearch unavailable"));

    const result = await refreshKeywordOrder({
      keyword: "dust remover",
      country: "US",
      throwIfUnavailable: true,
    });

    expect(result.appCount).toBeNull();
    expect(result.orderedAppIds).toEqual(["html-1", "html-2"]);
    expect(result.retryCooldown).toBe(cooldown);
    expect(result.appDocs).toEqual([
      expect.objectContaining({ appId: "html-1" }),
      expect.objectContaining({ appId: "html-2" }),
    ]);
    expect(mockedReportAppleContractChange).not.toHaveBeenCalled();
  });

  it("preserves Apple's cooldown when background refresh has no usable rank or count", async () => {
    const cooldown = new AppleRetryCooldownError(429, Date.now() + 60_000);
    mockedAsoAppleGet.mockRejectedValueOnce(cooldown).mockRejectedValueOnce(new Error("MZSearch unavailable"));

    await expect(refreshKeywordOrder({
      keyword: "rate limited",
      country: "US",
      throwIfUnavailable: true,
    })).rejects.toBe(cooldown);
  });

  it("uses exact lookup rating count for first apps when lookup is used", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtml(),
    } as never);

    mockedFetchAppStoreLookupAppDocs.mockResolvedValue([
      {
        appId: "1",
        country: "US",
        name: "Lookup 1",
        averageUserRating: 4.8,
        userRatingCount: 130123,
        releaseDate: "2022-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "2",
        country: "US",
        name: "Lookup 2",
        averageUserRating: 4.7,
        userRatingCount: 12100,
        releaseDate: "2021-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "3",
        country: "US",
        name: "Lookup 3",
        averageUserRating: 4.6,
        userRatingCount: 3600,
        releaseDate: "2020-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "4",
        country: "US",
        name: "Lookup 4",
        averageUserRating: 4.5,
        userRatingCount: 890,
        releaseDate: "2019-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "5",
        country: "US",
        name: "Lookup 5",
        averageUserRating: 4.4,
        userRatingCount: 1250,
        releaseDate: "2018-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
    ]);

    const result = await enrichKeyword(
      {
        keyword: "word game",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () => [],
      }
    );

    expect(result.appDocs[0]).toEqual(
      expect.objectContaining({
        appId: "1",
        country: "US",
        userRatingCount: 130123,
        releaseDate: "2022-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      })
    );
    expect(result.appDocs[1]).toEqual(
      expect.objectContaining({
        appId: "2",
        country: "US",
        userRatingCount: 12100,
      })
    );
    expect(mockedLogger.debug).toHaveBeenCalledWith(
      "[aso-enrichment] enrich source",
      expect.objectContaining({
        keyword: "word game",
        country: "US",
        mode: "search-page",
      })
    );
    expect(mockedLogger.debug).toHaveBeenCalledWith(
      "[aso-enrichment] enrich result",
      expect.objectContaining({
        keyword: "word game",
        country: "US",
        mode: "search-page",
      })
    );
  });

  it("keeps cached ratings when a fresh search lockup omits them", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"], [], {
        lockupOverridesById: {
          "1": { rating: undefined, ratingCount: undefined },
        },
      }),
    } as never);

    const result = await enrichKeyword(
      { keyword: "pitch gauge", country: "US", popularity: 40 },
      {
        getAppDocs: async () =>
          buildCompleteCachedTopDocs(["1", "2", "3", "4", "5"]),
      }
    );

    expect(mockedFetchAppStoreLookupAppDocs).not.toHaveBeenCalled();
    expect(result.appDocs.find((doc) => doc.appId === "1")).toEqual(
      expect.objectContaining({ averageUserRating: 4.8, userRatingCount: 1000 })
    );
  });

  it("stores an explicit zero rating from a fresh search lockup", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"], [], {
        lockupOverridesById: { "1": { rating: 0, ratingCount: "0" } },
      }),
    } as never);

    const result = await enrichKeyword(
      { keyword: "pitch gauge", country: "US", popularity: 40 },
      {
        getAppDocs: async () =>
          buildCompleteCachedTopDocs(["1", "2", "3", "4", "5"]),
      }
    );

    expect(result.appDocs.find((doc) => doc.appId === "1")).toEqual(
      expect.objectContaining({ averageUserRating: 0, userRatingCount: 0 })
    );
  });

  it("leaves ratings unknown for a search lockup without rating fields", async () => {
    mockedAsoAppleGet.mockResolvedValueOnce({
      data: buildSearchHtmlForIds(["389715382"], [], {
        lockupOverridesById: {
          "389715382": { rating: undefined, ratingCount: undefined },
        },
      }),
    } as never);

    const result = await refreshKeywordOrder({
      country: "US",
      keyword: "pitch gauge",
    });

    expect(result.appDocs[0].averageUserRating).toBeUndefined();
    expect(result.appDocs[0].userRatingCount).toBeUndefined();
  });

  it("keeps the lockup rating count when the lookup does not report one", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"]),
    } as never);
    mockedFetchAppStoreLookupAppDocs.mockResolvedValue(
      ["1", "2", "3", "4", "5"].map((appId) => ({
        appId,
        country: "US",
        name: `Lookup ${appId}`,
        releaseDate: "2020-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      }))
    );

    const result = await enrichKeyword(
      { keyword: "pitch gauge", country: "US", popularity: 40 },
      { getAppDocs: async () => [] }
    );

    expect(result.appDocs.find((doc) => doc.appId === "1")).toEqual(
      expect.objectContaining({ averageUserRating: 4.9, userRatingCount: 1000 })
    );
  });

  it("refetches lookup details when cached top app is missing dates", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"]),
    } as never);

    mockedFetchAppStoreLookupAppDocs.mockResolvedValue([
      {
        appId: "1",
        country: "US",
        name: "Lookup 1",
        averageUserRating: 4.8,
        userRatingCount: 1111,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
    ]);

    const result = await enrichKeyword(
      {
        keyword: "word game",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () => [
          {
            appId: "1",
            country: "US",
            name: "Cached 1",
            averageUserRating: 4.7,
            userRatingCount: 1000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: null,
            currentVersionReleaseDate: null,
          },
          {
            appId: "2",
            country: "US",
            name: "Cached 2",
            averageUserRating: 4.6,
            userRatingCount: 2000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
          },
          {
            appId: "3",
            country: "US",
            name: "Cached 3",
            averageUserRating: 4.5,
            userRatingCount: 3000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
          },
          {
            appId: "4",
            country: "US",
            name: "Cached 4",
            averageUserRating: 4.4,
            userRatingCount: 4000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
          },
          {
            appId: "5",
            country: "US",
            name: "Cached 5",
            averageUserRating: 4.3,
            userRatingCount: 5000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
          },
        ],
      }
    );

    expect(mockedFetchAppStoreLookupAppDocs).toHaveBeenCalledWith(
      expect.objectContaining({
        country: "US",
        appIds: ["1"],
      })
    );
    expect(result.appDocs.find((doc) => doc.appId === "1")).toEqual(
      expect.objectContaining({
        appId: "1",
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      })
    );
  });

  it("applies lookup cooldown for unresolved top-app docs across nearby keywords", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"]),
    } as never);
    mockedFetchAppStoreLookupAppDocs.mockResolvedValue([
      {
        appId: "1",
        country: "US",
        name: "Lookup 1 Missing Dates",
        averageUserRating: 4.8,
        userRatingCount: 1111,
        releaseDate: null,
        currentVersionReleaseDate: null,
      },
    ]);

    const getAppDocs = async () => [
      {
        appId: "1",
        country: "US",
        name: "Cached 1",
        averageUserRating: 4.7,
        userRatingCount: 1000,
        expiresAt: "2099-01-01T00:00:00.000Z",
        releaseDate: null,
        currentVersionReleaseDate: null,
      },
      {
        appId: "2",
        country: "US",
        name: "Cached 2",
        averageUserRating: 4.6,
        userRatingCount: 2000,
        expiresAt: "2099-01-01T00:00:00.000Z",
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "3",
        country: "US",
        name: "Cached 3",
        averageUserRating: 4.5,
        userRatingCount: 3000,
        expiresAt: "2099-01-01T00:00:00.000Z",
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "4",
        country: "US",
        name: "Cached 4",
        averageUserRating: 4.4,
        userRatingCount: 4000,
        expiresAt: "2099-01-01T00:00:00.000Z",
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "5",
        country: "US",
        name: "Cached 5",
        averageUserRating: 4.3,
        userRatingCount: 5000,
        expiresAt: "2099-01-01T00:00:00.000Z",
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
    ];

    await expect(
      enrichKeyword(
        {
          keyword: "word game",
          country: "US",
          popularity: 66,
        },
        { getAppDocs }
      )
    ).rejects.toThrow("Insufficient top-app docs for difficulty scoring");

    expect(mockedFetchAppStoreLookupAppDocs).toHaveBeenCalledTimes(2);

    await expect(
      enrichKeyword(
        {
          keyword: "word game plus",
          country: "US",
          popularity: 66,
        },
        { getAppDocs }
      )
    ).rejects.toThrow("Insufficient top-app docs for difficulty scoring");

    expect(mockedFetchAppStoreLookupAppDocs).toHaveBeenCalledTimes(2);
  });

  it("skips bundle search results when building top app ids for difficulty docs", async () => {
    const bundleId = "1814195639";
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", bundleId, "3", "4"], ["5", "6"], {
        kindsById: {
          [bundleId]: "BundleSearchResult",
        },
        resultTypesById: {
          [bundleId]: "bundle",
        },
      }),
    } as never);
    mockedFetchAppStoreLookupAppDocs.mockResolvedValue([
      {
        appId: "1",
        country: "US",
        name: "Lookup 1",
        averageUserRating: 4.8,
        userRatingCount: 1000,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "2",
        country: "US",
        name: "Lookup 2",
        averageUserRating: 4.7,
        userRatingCount: 2000,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "3",
        country: "US",
        name: "Lookup 3",
        averageUserRating: 4.6,
        userRatingCount: 3000,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "4",
        country: "US",
        name: "Lookup 4",
        averageUserRating: 4.5,
        userRatingCount: 4000,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "5",
        country: "US",
        name: "Lookup 5",
        averageUserRating: 4.4,
        userRatingCount: 5000,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
    ]);

    const result = await enrichKeyword(
      {
        keyword: "youtube",
        country: "US",
        popularity: 92,
      },
      {
        getAppDocs: async () => [],
      }
    );

    expect(result.orderedAppIds.slice(0, 5)).toEqual(["1", "2", "3", "4", "5"]);
    expect(result.orderedAppIds).not.toContain(bundleId);
    const lookupCalls = mockedFetchAppStoreLookupAppDocs.mock.calls.map(
      (call) => call[0]
    );
    expect(lookupCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          country: "US",
          appIds: ["1", "2", "3", "4"],
        }),
        expect.objectContaining({
          country: "US",
          appIds: ["5"],
        }),
      ])
    );
    for (const call of lookupCalls) {
      expect(call?.appIds ?? []).not.toContain(bundleId);
    }
  });

  it("matches keywords per localization and does not mix words across localizations", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"]),
    } as never);

    const result = await enrichKeyword(
      {
        keyword: "app dormir",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () => [
          {
            appId: "1",
            country: "US",
            name: "Cached 1",
            averageUserRating: 4.7,
            userRatingCount: 1000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
            additionalLocalizations: {
              "es-MX": {
                name: "dormir rapido",
              },
            },
          },
          {
            appId: "2",
            country: "US",
            name: "Cached 2",
            averageUserRating: 4.6,
            userRatingCount: 2000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
            additionalLocalizations: {
              "es-MX": {
                name: "app dormir rapido",
              },
            },
          },
          {
            appId: "3",
            country: "US",
            name: "Cached 3",
            averageUserRating: 4.5,
            userRatingCount: 3000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
          },
          {
            appId: "4",
            country: "US",
            name: "Cached 4",
            averageUserRating: 4.4,
            userRatingCount: 4000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
          },
          {
            appId: "5",
            country: "US",
            name: "Cached 5",
            averageUserRating: 4.3,
            userRatingCount: 5000,
            expiresAt: "2099-01-01T00:00:00.000Z",
            releaseDate: "2024-01-01T00:00:00.000Z",
            currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
          },
        ],
      }
    );

    expect(result.keywordMatch).toBe("titleExactPhrase");
  });

  it("does not set expiresAt for non-top apps without app-specific lookup", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5", "6"]),
    } as never);

    mockedFetchAppStoreLookupAppDocs.mockResolvedValue([
      {
        appId: "1",
        country: "US",
        name: "Lookup 1",
        averageUserRating: 4.8,
        userRatingCount: 1111,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "2",
        country: "US",
        name: "Lookup 2",
        averageUserRating: 4.7,
        userRatingCount: 2222,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "3",
        country: "US",
        name: "Lookup 3",
        averageUserRating: 4.6,
        userRatingCount: 3333,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "4",
        country: "US",
        name: "Lookup 4",
        averageUserRating: 4.5,
        userRatingCount: 4444,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      {
        appId: "5",
        country: "US",
        name: "Lookup 5",
        averageUserRating: 4.4,
        userRatingCount: 5555,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
    ]);

    const result = await enrichKeyword(
      {
        keyword: "word game",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () => [],
      }
    );

    expect(
      result.appDocs.find((doc) => doc.appId === "6")?.expiresAt
    ).toBeUndefined();
    expect(result.appDocs.find((doc) => doc.appId === "1")?.expiresAt).toBe(
      "2099-01-01T00:00:00.000Z"
    );
  });

  it("backfills missing top docs from cache and lookup when lockups are sparse", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3"], ["4", "5", "6"]),
    } as never);

    const lookupById: Record<string, any> = {
      "1": {
        appId: "1",
        country: "US",
        name: "Lookup 1",
        averageUserRating: 4.8,
        userRatingCount: 1111,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      "2": {
        appId: "2",
        country: "US",
        name: "Lookup 2",
        averageUserRating: 4.7,
        userRatingCount: 2222,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      "3": {
        appId: "3",
        country: "US",
        name: "Lookup 3",
        averageUserRating: 4.6,
        userRatingCount: 3333,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
      "5": {
        appId: "5",
        country: "US",
        name: "Lookup 5",
        averageUserRating: 4.4,
        userRatingCount: 5555,
        releaseDate: "2024-01-01T00:00:00.000Z",
        currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
      },
    };
    mockedFetchAppStoreLookupAppDocs.mockImplementation(async ({ appIds }) =>
      appIds.flatMap((id) => (lookupById[id] ? [lookupById[id]] : []))
    );

    const result = await enrichKeyword(
      {
        keyword: "word game",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async (appIds) =>
          appIds.includes("4")
            ? [
                {
                  appId: "4",
                  country: "US",
                  name: "Cached 4",
                  averageUserRating: 4.5,
                  userRatingCount: 4444,
                  releaseDate: "2024-01-01T00:00:00.000Z",
                  currentVersionReleaseDate: "2025-01-01T00:00:00.000Z",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                },
              ]
            : [],
      }
    );

    expect(result.orderedAppIds.slice(0, 5)).toEqual(["1", "2", "3", "4", "5"]);
    const docsForDifficultyCount = result.orderedAppIds
      .slice(0, 5)
      .filter((id) => result.appDocs.some((doc) => doc.appId === id)).length;
    expect(docsForDifficultyCount).toBe(5);
    expect(result.appDocs.find((doc) => doc.appId === "4")).toEqual(
      expect.objectContaining({
        appId: "4",
        name: "Cached 4",
      })
    );
    expect(result.appDocs.find((doc) => doc.appId === "5")).toEqual(
      expect.objectContaining({
        appId: "5",
        name: "Lookup 5",
        expiresAt: "2099-01-01T00:00:00.000Z",
      })
    );
  });

  it.each(["app-store", "itunes", "recovered"] as const)(
    "preserves required lookup cooldowns after fallback (%s)",
    async (outcome) => {
      const actualLookup = jest.requireActual<
        typeof import("./aso-app-doc-service")
      >("./aso-app-doc-service");
      mockedFetchAppStoreLookupAppDocs.mockImplementation(
        actualLookup.fetchAppStoreLookupAppDocs
      );
      const cooldown = new AppleRetryCooldownError(503, Date.now() + 120_000);
      mockedAsoAppleGet.mockImplementation(async (url) => {
        if (url.includes("/iphone/search")) {
          return { data: buildSearchHtml() } as never;
        }
        if (url === "https://apps.apple.com/app/id5") {
          if (outcome === "itunes") return { status: 404 } as never;
          throw cooldown;
        }
        if (url === "https://itunes.apple.com/lookup") {
          if (outcome === "itunes") throw cooldown;
          const results =
            outcome === "recovered"
              ? [{
                  trackId: 5,
                  kind: "software",
                  trackName: "App 5",
                  releaseDate: "2024-01-01T00:00:00Z",
                  currentVersionReleaseDate: "2025-01-01T00:00:00Z",
                  userRatingCount: 1000,
                }]
              : [];
          return { data: { results } } as never;
        }
        throw new Error(`Unexpected request: ${url}`);
      });
      const result = enrichKeyword(
        { keyword: "word game", country: "US", popularity: 66 },
        {
          getAppDocs: async (appIds) =>
            buildCompleteCachedTopDocs(appIds.filter((id) => id !== "5")),
        }
      );

      if (outcome === "recovered") {
        await expect(result).resolves.toMatchObject({ appCount: 5 });
      } else {
        await expect(result).rejects.toBe(cooldown);
      }
      expect(mockedAsoAppleGet.mock.calls.map(([url]) => url)).toEqual([
        expect.stringContaining("/iphone/search"),
        "https://apps.apple.com/app/id5",
        "https://itunes.apple.com/lookup",
      ]);
    }
  );

  it("fails with INSUFFICIENT_DOCS when top docs remain missing for competitive keywords", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3"], ["4", "5"]),
    } as never);
    mockedFetchAppStoreLookupAppDocs.mockResolvedValue([]);

    await expect(
      enrichKeyword(
        {
          keyword: "word game",
          country: "US",
          popularity: 66,
        },
        {
          getAppDocs: async () => [],
        }
      )
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_DOCS",
      statusCode: 503,
    });
  });

  it("fails with INSUFFICIENT_DOCS when top docs exist but release dates remain missing", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3"], ["4", "5"]),
    } as never);
    mockedFetchAppStoreLookupAppDocs.mockResolvedValue([]);

    await expect(
      enrichKeyword(
        {
          keyword: "word game",
          country: "US",
          popularity: 66,
        },
        {
          getAppDocs: async (appIds) =>
            appIds.map((appId) => ({
              appId,
              country: "US",
              name: `Cached ${appId}`,
              averageUserRating: 4.5,
              userRatingCount: 1000,
              releaseDate: null,
              currentVersionReleaseDate: null,
              expiresAt: "2099-01-01T00:00:00.000Z",
            })),
        }
      )
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_DOCS",
      statusCode: 503,
    });
  });

  it("detects brand keyword from search lockup publisher", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"], [], {
        developerNamesById: {
          "1": "Dream Labs LLC",
        },
        ratingCountById: {
          "1": 1500,
        },
      }),
    } as never);

    const result = await enrichKeyword(
      {
        keyword: "dream labs",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () =>
          buildCompleteCachedTopDocs(["1", "2", "3", "4", "5"]),
      }
    );

    expect(result.isBrandKeyword).toBe(true);
  });

  it("detects brand keyword from lookup fallback publisher", async () => {
    mockedAsoAppleGet
      .mockResolvedValueOnce({
        data: "<html><body>no serialized data</body></html>",
      } as never)
      .mockResolvedValueOnce({
        data: {
          pageData: {
            bubbles: [
              {
                name: "software",
                results: [
                  { id: "1" },
                  { id: "2" },
                  { id: "3" },
                  { id: "4" },
                  { id: "5" },
                ],
              },
            ],
          },
        },
      } as never);
    mockedFetchAppStoreLookupAppDocs.mockResolvedValue(
      buildCompleteCachedTopDocs(["1", "2", "3", "4", "5"], {
        publisherNamesById: {
          "1": "Acme Studios",
          "2": "Other One",
          "3": "Other Two",
          "4": "Other Three",
          "5": "Other Four",
        },
      }).map((doc) => ({
        ...doc,
        userRatingCount: doc.appId === "1" ? 2000 : doc.userRatingCount,
      }))
    );

    const result = await enrichKeyword({
      keyword: "acme studios",
      country: "US",
      popularity: 66,
    });

    expect(result.isBrandKeyword).toBe(true);
  });

  it("returns non-brand when #1 publisher tokens do not match keyword", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"], [], {
        developerNamesById: {
          "1": "Different Publisher",
        },
        ratingCountById: {
          "1": 3000,
        },
      }),
    } as never);

    const result = await enrichKeyword(
      {
        keyword: "acme sleep",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () =>
          buildCompleteCachedTopDocs(["1", "2", "3", "4", "5"]),
      }
    );

    expect(result.isBrandKeyword).toBe(false);
  });

  it("marks weak leader as brand when independent runner-up median ratings are strong", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"], [], {
        developerNamesById: {
          "1": "Acme Labs",
          "2": "Runner A",
          "3": "Runner B",
          "4": "Runner C",
          "5": "Runner D",
        },
        ratingCountById: {
          "1": 500,
          "2": 12000,
          "3": 15000,
          "4": 20000,
          "5": 8000,
        },
      }),
    } as never);

    const result = await enrichKeyword(
      {
        keyword: "acme labs",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () =>
          buildCompleteCachedTopDocs(["1", "2", "3", "4", "5"]),
      }
    );

    expect(result.isBrandKeyword).toBe(true);
  });

  it("marks weak leader as non-brand when independent runner-up median ratings are weak", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"], [], {
        developerNamesById: {
          "1": "Acme Labs",
          "2": "Runner A",
          "3": "Runner B",
          "4": "Runner C",
          "5": "Runner D",
        },
        ratingCountById: {
          "1": 500,
          "2": 1000,
          "3": 2000,
          "4": 5000,
          "5": 7000,
        },
      }),
    } as never);

    const result = await enrichKeyword(
      {
        keyword: "acme labs",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () =>
          buildCompleteCachedTopDocs(["1", "2", "3", "4", "5"]),
      }
    );

    expect(result.isBrandKeyword).toBe(false);
  });

  it("defaults brand detection to false when publisher metadata is missing", async () => {
    mockedAsoAppleGet.mockResolvedValue({
      data: buildSearchHtmlForIds(["1", "2", "3", "4", "5"]),
    } as never);

    const result = await enrichKeyword(
      {
        keyword: "acme labs",
        country: "US",
        popularity: 66,
      },
      {
        getAppDocs: async () =>
          buildCompleteCachedTopDocs(["1", "2", "3", "4", "5"]).map((doc) => {
            const { publisherName, ...rest } = doc;
            return rest;
          }),
      }
    );

    expect(result.isBrandKeyword).toBe(false);
  });
});
