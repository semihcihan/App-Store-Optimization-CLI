import { computeAppExpiryIsoForApp } from "./aso-keyword-utils";
import type { AsoCacheRepository, AsoAppDoc } from "./aso-types";
import { normalizeCountryOnAppDocs } from "./aso-app-doc-utils";
import { asoAppleGet } from "./aso-apple-client";
import { AppleRetryCooldownError } from "../../runtime/apple-retry-cooldown";
import { logger } from "../../../utils/logger";
import {
  reportAppleContractChange,
  reportAppleUnexpectedContent,
} from "../../keywords/apple-http-trace";
import {
  inspectAppStorePageIdentity,
  type AppStorePageMismatch,
} from "./aso-app-store-page-identity";
import { ASO_APPLE_WEB_USER_AGENT } from "../../../shared/aso-apple-http";
import { isFreshAsoAppDoc } from "../../../shared/aso-app-doc-validity";
import {
  assertSupportedCountry,
  normalizeCountry,
} from "../../../domain/keywords/policy";

type AppStoreProductVersionHistoryItem = {
  releaseDate?: string;
};

type ItunesLookupResult = {
  trackId?: number;
  trackName?: string;
  sellerName?: string;
  averageUserRating?: number;
  userRatingCount?: number;
  releaseDate?: string;
  currentVersionReleaseDate?: string;
  artworkUrl512?: string;
  artworkUrl100?: string;
  artworkUrl60?: string;
  kind?: string;
  wrapperType?: string;
};

type ItunesLookupResponse = {
  resultCount?: number;
  results?: ItunesLookupResult[];
};

type AppStoreProductLookupPayload = {
  storePlatformData?: {
    "product-dv"?: {
      results?: Record<string, Record<string, unknown>>;
    };
  };
  pageData?: {
    componentName?: string;
    versionHistory?: AppStoreProductVersionHistoryItem[];
  };
};

type AppLookupDrift = {
  expectedContract: string;
  actualSignal: string;
  driftKind: string;
  statusCode?: number;
  pageIdentity?: AppStorePageMismatch;
};

type AppLookupResult =
  | { kind: "found"; doc: AsoAppDoc }
  | { kind: "unavailable"; doc: null }
  | { kind: "drift"; doc: null; drift: AppLookupDrift };

const APP_STORE_FRONT_ID_BY_COUNTRY: Record<string, string> = {
  US: "143441",
};

function getStoreFrontHeader(country: string): string {
  const id =
    APP_STORE_FRONT_ID_BY_COUNTRY[country.toUpperCase()] ??
    APP_STORE_FRONT_ID_BY_COUNTRY.US;
  return `${id}-1,29`;
}

function parseAppStorePayload(
  raw: unknown
): AppStoreProductLookupPayload | null {
  if (raw && typeof raw === "object")
    return raw as AppStoreProductLookupPayload;
  if (typeof raw !== "string") return null;

  try {
    return JSON.parse(raw) as AppStoreProductLookupPayload;
  } catch {
    const serializedDataMatch = raw.match(
      /<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/i
    );
    if (!serializedDataMatch?.[1]) return null;
    try {
      return JSON.parse(serializedDataMatch[1]) as AppStoreProductLookupPayload;
    } catch {
      return null;
    }
  }
}

function isExpectedUnavailableAppLookupResponse(
  raw: unknown,
  payload: AppStoreProductLookupPayload | null
): boolean {
  if (payload?.pageData?.componentName === "unsupported_product_page") {
    return true;
  }
  if (typeof raw !== "string") return false;
  return /<key>\s*dialogId\s*<\/key>\s*<string>\s*itemNotAvailable\s*<\/string>/i.test(
    raw
  );
}

// Undefined marks a missing rating, so merges and upserts keep the known value.
function readRating(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseAppDocFromPayload(
  payload: AppStoreProductLookupPayload,
  fallbackAppId: string,
  country: string
): AsoAppDoc | null {
  const results = payload.storePlatformData?.["product-dv"]?.results;
  if (!results || typeof results !== "object") return null;
  const product =
    results[fallbackAppId] ??
    (Object.values(results).find(
      (value) => value && typeof value === "object"
    ) as Record<string, unknown> | undefined);
  if (!product) return null;

  const appId =
    (typeof product.id === "string" && product.id.trim()) ||
    (typeof product.id === "number" ? String(product.id) : fallbackAppId);
  if (!appId) return null;

  const userRating =
    product.userRating && typeof product.userRating === "object"
      ? (product.userRating as Record<string, unknown>)
      : undefined;
  const artwork =
    product.artwork && typeof product.artwork === "object"
      ? (product.artwork as Record<string, unknown>)
      : undefined;
  const iconArtwork =
    product.iconArtwork && typeof product.iconArtwork === "object"
      ? (product.iconArtwork as Record<string, unknown>)
      : undefined;

  const versionHistory = payload.pageData?.versionHistory;
  const currentVersionReleaseDate =
    Array.isArray(versionHistory) && versionHistory.length > 0
      ? (versionHistory[0]?.releaseDate ?? null)
      : null;
  const releaseDate =
    typeof product.releaseDate === "string" ? product.releaseDate : null;
  const subtitle =
    typeof product.subtitle === "string" && product.subtitle.trim() !== ""
      ? product.subtitle
      : undefined;
  const publisherName = [
    product.artistName,
    product.sellerName,
    product.developerName,
  ].find((value) => typeof value === "string" && value.trim() !== "") as
    | string
    | undefined;

  if (!releaseDate || !currentVersionReleaseDate) {
    logger.debug("[aso-app-lookup] missing app date fields", {
      appId,
      country,
      hasReleaseDate: Boolean(releaseDate),
      hasCurrentVersionReleaseDate: Boolean(currentVersionReleaseDate),
      versionHistoryCount: Array.isArray(versionHistory)
        ? versionHistory.length
        : 0,
      productHasReleaseDateField: Object.prototype.hasOwnProperty.call(
        product,
        "releaseDate"
      ),
    });
  }

  return {
    appId,
    country,
    name: typeof product.name === "string" ? product.name : "",
    subtitle,
    ...(publisherName ? { publisherName } : {}),
    averageUserRating: readRating(userRating?.value),
    userRatingCount: readRating(userRating?.ratingCount),
    releaseDate,
    currentVersionReleaseDate,
    iconArtwork:
      typeof artwork?.url === "string"
        ? { url: artwork.url }
        : typeof iconArtwork?.url === "string"
          ? { url: iconArtwork.url }
          : undefined,
  };
}

function splitIntoChunks<T>(items: T[], size: number): T[][] {
  const chunkSize = Math.max(1, Math.floor(size));
  const chunks: T[][] = [];
  for (let idx = 0; idx < items.length; idx += chunkSize) {
    chunks.push(items.slice(idx, idx + chunkSize));
  }
  return chunks;
}

function parseItunesLookupResult(
  result: ItunesLookupResult,
  country: string
): AsoAppDoc | null {
  const kind = readString(result.kind)?.toLowerCase();
  const wrapperType = readString(result.wrapperType)?.toLowerCase();
  if (kind !== "software" && wrapperType !== "software") {
    return null;
  }

  const trackId =
    typeof result.trackId === "number" ? String(result.trackId) : null;
  if (!trackId) return null;
  const name = readString(result.trackName) ?? "";
  const publisherName = readString(result.sellerName) ?? undefined;
  const releaseDate = readString(result.releaseDate);
  const currentVersionReleaseDate = readString(
    result.currentVersionReleaseDate
  );
  const iconUrl =
    readString(result.artworkUrl512) ??
    readString(result.artworkUrl100) ??
    readString(result.artworkUrl60);

  return {
    appId: trackId,
    country,
    name,
    ...(publisherName ? { publisherName } : {}),
    averageUserRating: readRating(result.averageUserRating),
    userRatingCount: readRating(result.userRatingCount),
    releaseDate,
    currentVersionReleaseDate,
    ...(iconUrl ? { iconArtwork: { url: iconUrl } } : {}),
  };
}

async function fetchItunesLookupAppDocs(params: {
  country: string;
  appIds: string[];
  onCooldown: (appId: string, error: AppleRetryCooldownError) => void;
}): Promise<Map<string, AsoAppDoc>> {
  const byId = new Map<string, AsoAppDoc>();
  if (params.appIds.length === 0) return byId;

  const country = params.country.toUpperCase();
  const chunks = splitIntoChunks(params.appIds, 50);
  for (const [index, chunk] of chunks.entries()) {
    let response;
    try {
      response = await asoAppleGet<ItunesLookupResponse>(
        "https://itunes.apple.com/lookup",
        {
          operation: "itunes.lookup",
          params: {
            id: chunk.join(","),
            country: country.toLowerCase(),
            entity: "software",
          },
          headers: {
            "User-Agent": ASO_APPLE_WEB_USER_AGENT,
            Accept: "application/json,text/plain,*/*",
          },
          timeout: 30000,
        }
      );
    } catch (error) {
      if (error instanceof AppleRetryCooldownError) {
        for (const id of chunks.slice(index).flat()) params.onCooldown(id, error);
        break;
      }
      logger.debug("[aso-app-lookup] itunes lookup request failed", {
        country,
        requestedCount: chunk.length,
        appIds: chunk,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    if (!response || !response.data || typeof response.data !== "object") {
      continue;
    }
    const results = Array.isArray(response.data.results)
      ? response.data.results
      : [];
    for (const result of results) {
      const doc = parseItunesLookupResult(result, country);
      if (!doc) continue;
      byId.set(doc.appId, doc);
    }
  }

  return byId;
}

function mergeFallbackDoc(
  existing: AsoAppDoc | undefined,
  fallback: AsoAppDoc
): AsoAppDoc {
  if (!existing) return fallback;
  return {
    ...existing,
    ...(existing.name.trim() === "" ? { name: fallback.name } : {}),
    ...(existing.publisherName
      ? {}
      : { publisherName: fallback.publisherName }),
    ...(existing.releaseDate ? {} : { releaseDate: fallback.releaseDate }),
    ...(existing.currentVersionReleaseDate
      ? {}
      : { currentVersionReleaseDate: fallback.currentVersionReleaseDate }),
    ...(existing.iconArtwork ? {} : { iconArtwork: fallback.iconArtwork }),
    averageUserRating:
      (existing.averageUserRating ?? 0) > 0
        ? existing.averageUserRating
        : (fallback.averageUserRating ?? existing.averageUserRating),
    userRatingCount:
      (existing.userRatingCount ?? 0) > 0
        ? existing.userRatingCount
        : (fallback.userRatingCount ?? existing.userRatingCount),
  };
}

async function fetchAppDocById(
  country: string,
  appId: string
): Promise<AppLookupResult> {
  let response;
  try {
    response = await asoAppleGet(
      "https://apps.apple.com/app/id" + encodeURIComponent(appId),
      {
        operation: "appstore.app-lookup",
        headers: {
          "X-Apple-Store-Front": getStoreFrontHeader(country),
          Host: "apps.apple.com",
          "User-Agent": ASO_APPLE_WEB_USER_AGENT,
          Accept: "application/json,text/plain,*/*",
        },
        timeout: 30000,
        validateStatus: (status) => status === 200 || status === 404,
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.debug("[aso-app-lookup] request failed after retries", {
      appId,
      country: country.toUpperCase(),
      message,
    });
    throw error;
  }

  if (response.status === 404) {
    return { kind: "unavailable", doc: null };
  }

  const pageIdentity = inspectAppStorePageIdentity(
    response,
    "https://apps.apple.com/app/id" + encodeURIComponent(appId),
    country
  );
  if (pageIdentity) {
    return {
      kind: "drift",
      doc: null,
      drift: {
        statusCode: response.status,
        expectedContract:
          "Requested App Store app identity matches the lookup response",
        actualSignal: `unexpected_page ${pageIdentity.mismatchSource}`,
        driftKind: "unexpected_appstore_page",
        pageIdentity,
      },
    };
  }

  const payload = parseAppStorePayload(response.data);
  if (isExpectedUnavailableAppLookupResponse(response.data, payload)) {
    return { kind: "unavailable", doc: null };
  }
  if (!payload) {
    return {
      kind: "drift",
      doc: null,
      drift: {
        statusCode: response.status,
        expectedContract:
          "App lookup response is JSON/object or HTML with serialized-server-data JSON",
        actualSignal: `payload_parse_failed rawType=${typeof response.data}`,
        driftKind: "app_lookup_payload_parse_failed",
      },
    };
  }
  const parsedDoc = parseAppDocFromPayload(
    payload,
    appId,
    country.toUpperCase()
  );
  if (!parsedDoc) {
    return {
      kind: "drift",
      doc: null,
      drift: {
        statusCode: response.status,
        expectedContract:
          "App lookup payload has storePlatformData.product-dv.results with a product entry",
        actualSignal: "missing_product_payload",
        driftKind: "app_lookup_product_payload_missing",
      },
    };
  }

  return { kind: "found", doc: parsedDoc };
}

function reportAppLookupDrift(params: {
  appId: string;
  country: string;
  drift: AppLookupDrift;
  recovered: boolean;
}): void {
  const report = params.drift.pageIdentity
    ? reportAppleUnexpectedContent
    : reportAppleContractChange;
  report({
    provider: "apple-appstore",
    operation: "appstore.app-lookup",
    endpoint: "https://apps.apple.com/app/id{appId}",
    ...params.drift,
    context: {
      appId: params.appId,
      country: params.country,
      ...params.drift.pageIdentity,
    },
    isTerminal: !params.recovered,
    recoveryOutcome: params.recovered ? "recovered" : "unresolved",
    fallbackSource: "itunes.lookup",
  });
  if (params.drift.driftKind === "app_lookup_payload_parse_failed") {
    logger.debug("[aso-app-lookup] unparseable payload", {
      appId: params.appId,
      country: params.country,
    });
  }
}

export async function fetchAppStoreLookupAppDocs(params: {
  country: string;
  appIds: string[];
  arcadeAppIds?: string[];
  onCooldown?: (appId: string, error: AppleRetryCooldownError) => void;
}): Promise<AsoAppDoc[]> {
  const country = normalizeCountry(params.country);
  assertSupportedCountry(country);
  if (params.appIds.length === 0) return [];
  const uniqueIds = Array.from(
    new Set(params.appIds.map((id) => id.trim()).filter(Boolean))
  );
  const arcadeAppIds = new Set(params.arcadeAppIds);
  const primaryIds = uniqueIds.filter((id) => !arcadeAppIds.has(id));
  const cooldowns = new Map<string, AppleRetryCooldownError>();
  const recordCooldown = (appId: string, error: AppleRetryCooldownError) => {
    if (error.retryAt > (cooldowns.get(appId)?.retryAt ?? 0)) {
      cooldowns.set(appId, error);
    }
  };
  const lookupResults = await Promise.all(
    primaryIds.map(async (appId): Promise<AppLookupResult> => {
      try {
        return await fetchAppDocById(country, appId);
      } catch (error) {
        if (!(error instanceof AppleRetryCooldownError) || !params.onCooldown) {
          throw error;
        }
        recordCooldown(appId, error);
        return { kind: "unavailable", doc: null };
      }
    })
  );
  const byId = new Map(
    lookupResults
      .map((result) => result.doc)
      .filter((doc): doc is AsoAppDoc => doc != null)
      .map((doc) => [doc.appId, doc])
  );
  const unresolvedIds = uniqueIds.filter((id) => {
    const doc = byId.get(id);
    if (!doc) return true;
    return !doc.releaseDate || !doc.currentVersionReleaseDate;
  });
  const fallbackById = await fetchItunesLookupAppDocs({
    country,
    appIds: unresolvedIds,
    onCooldown: recordCooldown,
  });
  for (const id of unresolvedIds) {
    const fallback = fallbackById.get(id);
    if (fallback) {
      const merged = mergeFallbackDoc(byId.get(id), fallback);
      byId.set(id, arcadeAppIds.has(id) ? { ...merged, isArcade: true } : merged);
    }
    const doc = byId.get(id);
    const cooldown = cooldowns.get(id);
    if (cooldown && (!doc?.releaseDate || !doc.currentVersionReleaseDate)) {
      params.onCooldown?.(id, cooldown);
    }
  }
  lookupResults.forEach((result, index) => {
    if (result.kind !== "drift") return;
    const appId = primaryIds[index];
    reportAppLookupDrift({
      appId,
      country,
      drift: result.drift,
      recovered: byId.has(appId),
    });
  });
  const parsedDocs = uniqueIds
    .map((id) => byId.get(id))
    .filter((doc): doc is AsoAppDoc => doc != null);
  logger.debug("[aso-app-lookup] lookup batch summary", {
    country: country.toUpperCase(),
    requestedCount: uniqueIds.length,
    parsedCount: parsedDocs.length,
    skippedCount: uniqueIds.length - parsedDocs.length,
    unresolvedCount: unresolvedIds.length,
    fallbackResolvedCount: unresolvedIds.filter((id) => {
      const doc = byId.get(id);
      return Boolean(doc?.releaseDate && doc?.currentVersionReleaseDate);
    }).length,
  });
  return normalizeCountryOnAppDocs(country, parsedDocs);
}

export async function getAsoAppDocs(params: {
  country: string;
  appIds: string[];
  forceLookup?: boolean;
  repository: AsoCacheRepository;
}): Promise<AsoAppDoc[]> {
  const country = normalizeCountry(params.country);
  assertSupportedCountry(country);

  const appIds = Array.from(
    new Set(params.appIds.map((id) => id.trim()).filter(Boolean))
  );
  if (appIds.length === 0) return [];

  if (!params.repository.getAppDocs) {
    return [];
  }

  const forceLookup = params.forceLookup === true;
  const cached = forceLookup
    ? []
    : normalizeCountryOnAppDocs(
        country,
        await params.repository.getAppDocs({ country, appIds })
      );
  const nowMs = Date.now();
  const resultById = new Map(
    cached
      .filter((doc) => isFreshAsoAppDoc(doc, nowMs))
      .map((doc) => [doc.appId, doc])
  );
  const missingIds = forceLookup
    ? appIds
    : appIds.filter((id) => !resultById.has(id));

  if (missingIds.length > 0) {
    const fetchedRaw = await fetchAppStoreLookupAppDocs({
      country,
      appIds: missingIds,
    });
    const fetched = normalizeCountryOnAppDocs(country, fetchedRaw).map(
      (doc) => ({
        ...doc,
        expiresAt:
          doc.releaseDate && doc.currentVersionReleaseDate
            ? (doc.expiresAt ?? computeAppExpiryIsoForApp())
            : undefined,
      })
    );
    for (const doc of fetched) {
      resultById.set(doc.appId, doc);
    }
    if (fetched.length > 0) {
      await params.repository.upsertMany({
        country,
        items: [],
        appDocs: fetched,
      });
    }
  }
  return appIds
    .map((id) => resultById.get(id))
    .filter((doc): doc is AsoAppDoc => doc != null);
}
