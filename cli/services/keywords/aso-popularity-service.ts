import { ContextualError } from "../../utils/error-handling-helpers";
import { logger } from "../../utils/logger";
import { asoAuthService } from "../auth/aso-auth-service";
import { AppleRetryCooldownError } from "../runtime/apple-retry-cooldown";
import { getConfiguredAsoAdamId } from "./aso-adam-id-service";
import {
  requestPopularitiesWithKwsRetry,
  type PopularityAttemptResult,
  type PopularityResponse,
} from "./aso-apple-popularity-client";
import {
  reportAppleContractChange,
  withAppleHttpTraceContext,
} from "./apple-http-trace";
import {
  normalizeAppleUpstreamError,
  type NormalizedAppleUpstreamError,
} from "./apple-upstream-error";
import { getAsoResilienceConfig } from "../../shared/aso-resilience";
import type { FailedKeyword } from "./aso-types";
import {
  ASO_MAX_KEYWORDS,
  ASO_MAX_KEYWORDS_PER_CALL_ERROR,
} from "../../shared/aso-keyword-limits";

const AUTH_REAUTH_REQUIRED_ERROR_CODE = "ASO_AUTH_REAUTH_REQUIRED";
const NO_USER_OWNED_APPS_FOUND_CODE = "NO_USER_OWNED_APPS_FOUND_CODE";
const KWS_NO_ORG_CONTENT_PROVIDERS = "KWS_NO_ORG_CONTENT_PROVIDERS";
const APPLE_POPULARITY_URL =
  "https://app-ads.apple.com/cm/api/v2/keywords/popularities";

type FetchKeywordPopularitiesOptions = {
  allowInteractiveAuthRecovery?: boolean;
};

type KeywordPopularityResult = {
  popularities: Record<string, number>;
  failedKeywords: FailedKeyword[];
};

export class AsoAuthReauthRequiredError extends ContextualError {
  readonly code = AUTH_REAUTH_REQUIRED_ERROR_CODE;

  constructor(message: string) {
    super(message);
    this.name = "AsoAuthReauthRequiredError";
  }
}

export function isAsoAuthReauthRequiredError(error: unknown): boolean {
  return (
    error instanceof AsoAuthReauthRequiredError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === AUTH_REAUTH_REQUIRED_ERROR_CODE)
  );
}

function sanitizeKeyword(keyword: string): string {
  return keyword.trim().toLowerCase();
}

function requireAdamId(): string {
  const adamId = getConfiguredAsoAdamId();
  if (!adamId) {
    throw new ContextualError(
      "Primary App ID is missing. Run 'aso --primary-app-id <id>' or run 'aso' to set it."
    );
  }
  return adamId;
}

function isRefreshError(statusCode: number, data: PopularityResponse): boolean {
  return statusCode === 403 && data.internalErrorCode === "REFRESH";
}

function firstMessageCode(data: PopularityResponse): string | undefined {
  return data.error?.errors?.[0]?.messageCode;
}

function firstMessage(data: PopularityResponse): string | undefined {
  return data.error?.errors?.[0]?.message;
}

function isPrimaryAppIdAccessMessageCode(messageCode: string): boolean {
  return messageCode === NO_USER_OWNED_APPS_FOUND_CODE;
}

function isPrimaryAppIdAccessError(
  statusCode: number,
  data: PopularityResponse
): boolean {
  if (statusCode !== 403) return false;
  const messageCode = firstMessageCode(data) || "";
  if (isPrimaryAppIdAccessMessageCode(messageCode)) {
    return true;
  }
  const message = (firstMessage(data) || "").toLowerCase();
  return message.includes("no user owned apps found");
}

function isKnownBusiness403(data: PopularityResponse): boolean {
  const messageCode = firstMessageCode(data) || "";
  if (
    messageCode.startsWith("KWS_") ||
    isPrimaryAppIdAccessMessageCode(messageCode)
  ) {
    return true;
  }
  const message = (firstMessage(data) || "").toLowerCase();
  return message.includes("no user owned apps found");
}

function isAuthFailure(statusCode: number, data: PopularityResponse): boolean {
  if (statusCode === 401) return true;
  if (isRefreshError(statusCode, data)) return true;
  if (statusCode !== 403) return false;
  return !isKnownBusiness403(data);
}

function logPopularityResponse(
  stage: string,
  statusCode: number,
  data: PopularityResponse
): void {
  logger.debug(
    `[aso-popularity] ${stage} response status=${statusCode} apiStatus=${
      data.status || "unknown"
    } requestID=${data.requestID || "none"} internalErrorCode=${
      data.internalErrorCode || "none"
    } messageCode=${firstMessageCode(data) || "none"} message=${
      firstMessage(data) || "none"
    } items=${data.data?.length || 0}`
  );
}

export class AsoPopularityService {
  async fetchKeywordPopularitiesWithFailures(
    keywords: string[],
    options?: FetchKeywordPopularitiesOptions
  ): Promise<KeywordPopularityResult> {
    if (keywords.length > ASO_MAX_KEYWORDS) {
      throw new ContextualError(ASO_MAX_KEYWORDS_PER_CALL_ERROR);
    }

    const sanitizedToOriginal = new Map<string, string>();
    for (const keyword of keywords) {
      const sanitized = sanitizeKeyword(keyword);
      if (sanitized) {
        sanitizedToOriginal.set(sanitized, keyword);
      }
    }

    const sanitizedKeywords = Array.from(sanitizedToOriginal.keys());
    if (sanitizedKeywords.length === 0) {
      return {
        popularities: {},
        failedKeywords: [],
      };
    }
    const adamId = requireAdamId();
    logger.debug(
      `[aso-popularity] requesting popularities terms=${sanitizedKeywords.length} adamId=${adamId}`
    );

    const allowInteractiveAuthRecovery =
      options?.allowInteractiveAuthRecovery !== false;
    let cookieHeader = await asoAuthService.getCookieHeader(APPLE_POPULARITY_URL);
    let checkedAppAdsSession = false;
    if (!cookieHeader.trim()) {
      if (!allowInteractiveAuthRecovery) {
        throw new AsoAuthReauthRequiredError(
          "Apple Search Ads session expired. Reauthentication is required."
        );
      }
      logger.debug(
        "[aso-popularity] no cached cookie header, reauthenticating"
      );
      cookieHeader = await asoAuthService.reAuthenticate();
    }
    const requestWithAuthRecovery = async (
      terms: string[],
      stageLabel: string,
      options?: { maxAttempts?: number }
    ): Promise<PopularityAttemptResult> => {
      logger.debug(
        `[aso-popularity] sending ${stageLabel} request cookieHeaderLength=${cookieHeader.length} terms=${terms.length}`
      );
      let response = await requestPopularitiesWithKwsRetry(
        terms,
        cookieHeader,
        adamId,
        options
      );
      logPopularityResponse(stageLabel, response.statusCode, response.data);

      // The popularity endpoint can return 503 for a session Apple Ads redirects to sign-in.
      let authRequired = isAuthFailure(response.statusCode, response.data);
      if (
        response.statusCode === 503 &&
        response.retryAt == null &&
        !checkedAppAdsSession
      ) {
        checkedAppAdsSession = true;
        authRequired = await asoAuthService.isAppAdsSignInRequired();
        if (!authRequired) {
          // A reachable App Ads page does not establish that the popularity session is usable.
          const refreshedHeader = await asoAuthService.refreshSavedAppAdsSession(
            APPLE_POPULARITY_URL,
            cookieHeader
          );
          if (refreshedHeader) {
            cookieHeader = refreshedHeader;
            response = await requestPopularitiesWithKwsRetry(terms, cookieHeader, adamId, { maxAttempts: 1 });
            logPopularityResponse(`${stageLabel}-post-session-refresh`, response.statusCode, response.data);
            authRequired = isAuthFailure(response.statusCode, response.data);
          }
        }
      }

      if (authRequired) {
        if (!allowInteractiveAuthRecovery) {
          throw new AsoAuthReauthRequiredError(
            "Apple Search Ads session expired. Reauthentication is required."
          );
        }
        logger.debug(
          `[aso-popularity] ${stageLabel} auth failure detected, reauthenticating before retry`
        );
        cookieHeader = await asoAuthService.reAuthenticate();
        response = await requestPopularitiesWithKwsRetry(
          terms,
          cookieHeader,
          adamId,
          options
        );
        logPopularityResponse(
          `${stageLabel}-post-reauth`,
          response.statusCode,
          response.data
        );
      }

      return response;
    };

    const toFailedKeyword = (
      keyword: string,
      normalized: NormalizedAppleUpstreamError
    ): FailedKeyword => ({
      keyword,
      stage: "popularity",
      reasonCode: normalized.reasonCode,
      message: normalized.message,
      statusCode: normalized.statusCode,
      retryable: normalized.retryable,
      attempts: normalized.attempts,
      requestId: normalized.requestId,
      ...(normalized.retryAt != null && { retryAt: normalized.retryAt }),
    });

    const toContractFailure = (
      keyword: string,
      response: {
        statusCode: number;
        data: PopularityResponse;
        attempts?: number;
      }
    ): FailedKeyword => ({
      keyword,
      stage: "popularity",
      reasonCode: "APPLE_CONTRACT_DRIFT",
      message: "Apple popularity response did not include a usable result",
      statusCode: response.statusCode,
      retryable: false,
      attempts: response.attempts ?? 1,
      requestId: response.data.requestID,
    });

    const parseSuccessPopularities = (
      response: {
        statusCode: number;
        data: PopularityResponse;
        attempts?: number;
      },
      requestedTerms: string[]
    ): KeywordPopularityResult => {
      const result: Record<string, number> = {};
      const resolvedKeywords = new Set<string>();
      if (!Array.isArray(response.data.data)) {
        reportAppleContractChange({
          provider: "apple-search-ads",
          operation: "keywords-popularities-response",
          endpoint: APPLE_POPULARITY_URL,
          statusCode: response.statusCode,
          requestId: response.data.requestID,
          expectedContract:
            "Successful popularity response includes data[] entries with { name, popularity }",
          actualSignal: `status=${String(response.data.status || "unknown")} dataType=${typeof response.data.data}`,
          context: {
            termsCount: requestedTerms.length,
            hasErrorArray: Array.isArray(response.data.error?.errors),
          },
          isTerminal: true,
          driftKind: "popularity_data_not_array",
          recoveryOutcome: "unresolved",
        });
        return {
          popularities: result,
          failedKeywords: requestedTerms.map((term) =>
            toContractFailure(sanitizedToOriginal.get(term) ?? term, response)
          ),
        };
      }

      let invalidItemCount = 0;
      for (const item of response.data.data || []) {
        if (
          !item ||
          typeof item.name !== "string" ||
          (item.popularity !== null &&
            (typeof item.popularity !== "number" ||
              !Number.isFinite(item.popularity)))
        ) {
          invalidItemCount += 1;
          continue;
        }
        const originalKeyword = sanitizedToOriginal.get(
          sanitizeKeyword(item.name)
        );
        if (originalKeyword) {
          resolvedKeywords.add(originalKeyword);
          if (item.popularity !== null) {
            result[originalKeyword] = item.popularity;
          }
        }
      }
      const failedKeywords = requestedTerms
        .map((term) => sanitizedToOriginal.get(term) ?? term)
        .filter((keyword) => !resolvedKeywords.has(keyword))
        .map((keyword) => toContractFailure(keyword, response));
      if (invalidItemCount > 0) {
        reportAppleContractChange({
          provider: "apple-search-ads",
          operation: "keywords-popularities-response",
          endpoint: APPLE_POPULARITY_URL,
          statusCode: response.statusCode,
          requestId: response.data.requestID,
          expectedContract:
            "Popularity data[] items include a string name and numeric popularity|null",
          actualSignal: `invalidItems=${invalidItemCount} missingTerms=${failedKeywords.length}`,
          context: {
            termsCount: requestedTerms.length,
            returnedItems: response.data.data.length,
          },
          isTerminal: failedKeywords.length > 0,
          driftKind: "popularity_item_malformed",
          recoveryOutcome:
            failedKeywords.length > 0 ? "unresolved" : "retained_valid_data",
        });
      }
      if (failedKeywords.length > 0 && invalidItemCount === 0) {
        reportAppleContractChange({
          provider: "apple-search-ads",
          operation: "keywords-popularities-response",
          endpoint: APPLE_POPULARITY_URL,
          statusCode: response.statusCode,
          requestId: response.data.requestID,
          expectedContract:
            "Successful popularity response includes one usable result per requested term",
          actualSignal: `requestedTerms=${requestedTerms.length} resolvedTerms=${requestedTerms.length - failedKeywords.length} missingTerms=${failedKeywords.length}`,
          context: {
            termsCount: requestedTerms.length,
            returnedItems: response.data.data.length,
          },
          isTerminal: true,
          driftKind: "popularity_requested_terms_missing",
          recoveryOutcome: "unresolved",
        });
      }
      return { popularities: result, failedKeywords };
    };

    const toFailureFromResponse = (
      keyword: string,
      response: PopularityAttemptResult
    ): FailedKeyword => {
      const messageCode = firstMessageCode(response.data);
      const message =
        firstMessage(response.data) ||
        `Popularity API request failed with status ${response.statusCode}.`;
      logger.debug(
        `[aso-popularity] final failure status=${response.statusCode} requestID=${
          response.data.requestID || "none"
        } messageCode=${messageCode || "none"}`
      );
      const normalized = normalizeAppleUpstreamError({
        error: Object.assign(
          response.retryAt != null
            ? new AppleRetryCooldownError(response.statusCode, response.retryAt, message)
            : new Error(message),
          {
            statusCode: response.statusCode,
            code: messageCode || response.data.internalErrorCode,
          }
        ),
        operation: "keywords-popularities-response",
        attempts: response.attempts,
        requestId: response.data.requestID,
      });
      return toFailedKeyword(keyword, normalized);
    };

    const toFailureFromError = (
      keyword: string,
      error: unknown
    ): FailedKeyword => {
      const normalized = normalizeAppleUpstreamError({
        error,
        operation: "keywords-popularities-request",
        attempts: getAsoResilienceConfig().maxAttempts,
      });
      return toFailedKeyword(keyword, normalized);
    };

    let response = await requestWithAuthRecovery(sanitizedKeywords, "initial");

    if (response.statusCode !== 200 || response.data.status !== "success") {
      const messageCode = firstMessageCode(response.data);
      const message = firstMessage(response.data);
      if (isPrimaryAppIdAccessError(response.statusCode, response.data)) {
        throw withAppleHttpTraceContext(
          new ContextualError(
            `Primary App ID ${adamId} is not accessible for this Apple Ads account. Set a Primary App ID you can access with 'aso --primary-app-id <id>' and retry.${
              messageCode ? ` (messageCode=${messageCode})` : ""
            }`
          ),
          {
            provider: "apple-search-ads",
            operation: "keywords-popularities-response",
            context: {
              adamId,
              termsCount: sanitizedKeywords.length,
              statusCode: response.statusCode,
              requestID: response.data.requestID || null,
              messageCode: messageCode || null,
            },
            isTerminal: true,
          }
        );
      }
      if (
        response.statusCode === 403 &&
        messageCode === KWS_NO_ORG_CONTENT_PROVIDERS
      ) {
        logger.debug(
          `[aso-popularity] KWS_NO_ORG_CONTENT_PROVIDERS requestID=${
            response.data.requestID || "none"
          }; attempting keyword-level isolation`
        );
      }
      if (
        sanitizedKeywords.length === 1 ||
        response.statusCode === 429 ||
        response.retryAt != null
      ) {
        return {
          popularities: {},
          failedKeywords: sanitizedKeywords.map((term) =>
            toFailureFromResponse(
              sanitizedToOriginal.get(term) ?? term,
              response
            )
          ),
        };
      }

      const popularities: Record<string, number> = {};
      const failedKeywords: FailedKeyword[] = [];
      for (const [index, term] of sanitizedKeywords.entries()) {
        const keyword = sanitizedToOriginal.get(term) ?? term;
        let failure: FailedKeyword;
        try {
          const singleResponse = await requestWithAuthRecovery(
            [term],
            `isolation:${term}`,
            { maxAttempts: 1 }
          );
          if (
            singleResponse.statusCode === 200 &&
            singleResponse.data.status === "success"
          ) {
            const parsed = parseSuccessPopularities(singleResponse, [term]);
            Object.assign(popularities, parsed.popularities);
            failedKeywords.push(...parsed.failedKeywords);
            if (
              parsed.failedKeywords.length === 0 &&
              popularities[keyword] == null
            ) {
              popularities[keyword] = 1;
            }
            continue;
          }
          failure = toFailureFromResponse(keyword, singleResponse);
        } catch (error) {
          if (isAsoAuthReauthRequiredError(error)) throw error;
          failure = toFailureFromError(keyword, error);
        }
        failedKeywords.push(failure);
        if (failure.statusCode !== 429 && failure.retryAt == null) continue;
        failedKeywords.push(
          ...sanitizedKeywords.slice(index + 1).map((remainingTerm) => ({
            ...failure,
            keyword: sanitizedToOriginal.get(remainingTerm) ?? remainingTerm,
            attempts: 0,
            requestId: undefined,
          }))
        );
        break;
      }
      return {
        popularities,
        failedKeywords,
      };
    }

    return parseSuccessPopularities(response, sanitizedKeywords);
  }

  async fetchKeywordPopularities(
    keywords: string[],
    options?: FetchKeywordPopularitiesOptions
  ): Promise<Record<string, number>> {
    const result = await this.fetchKeywordPopularitiesWithFailures(
      keywords,
      options
    );
    if (result.failedKeywords.length > 0) {
      const first = result.failedKeywords[0];
      throw new ContextualError(first.message);
    }
    return result.popularities;
  }
}

export function summarizeFailedPopularityKeywords(
  failures: FailedKeyword[]
): string | null {
  if (failures.length === 0) return null;
  const preview = failures
    .slice(0, 5)
    .map(
      (failure) =>
        `${failure.keyword}:${failure.reasonCode}${
          failure.statusCode != null ? `(${failure.statusCode})` : ""
        }`
    )
    .join(", ");
  const suffix = failures.length > 5 ? ` (+${failures.length - 5} more)` : "";
  return `${preview}${suffix}`;
}

export const asoPopularityService = new AsoPopularityService();
