import { ContextualError } from "../../utils/error-handling-helpers";
import { logger } from "../../utils/logger";
import { asoAuthService, type AsoSignInMethod } from "../auth/aso-auth-service";
import { APPLE_POPULARITY_URL } from "../../shared/aso-apple-endpoints";
import { AppleRetryCooldownError } from "../runtime/apple-retry-cooldown";
import { getConfiguredAsoAdamId } from "./aso-adam-id-service";
import {
  getPopularityRetryCooldown,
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
export type FetchKeywordPopularitiesOptions = {
  allowInteractiveAuthRecovery?: boolean;
  authRecovery?: PopularityAuthRecovery;
};

export class PopularityAuthRecovery {
  triedRenewal = false;
  triedSignIn = false;
  signal?: AbortSignal;

  constructor(
    readonly signIn: () => Promise<unknown> = () => asoAuthService.reAuthenticate({ skipSavedSession: true }),
    readonly activeSignIn?: () => Promise<AsoSignInMethod> | undefined
  ) {}
}

type KeywordPopularityResult = {
  popularities: Record<string, number>;
  failedKeywords: FailedKeyword[];
};

export class AsoAuthReauthRequiredError extends ContextualError {
  readonly code = AUTH_REAUTH_REQUIRED_ERROR_CODE;

  constructor(message: string, readonly terminal = false) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "AsoAuthReauthRequiredError";
  }
}

export class PrimaryAppIdAccessError extends ContextualError {
  readonly code = "PRIMARY_APP_ID_RECONFIGURE_REQUIRED";

  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "PrimaryAppIdAccessError";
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

    const canSignIn = options?.allowInteractiveAuthRecovery !== false;
    const recovery = options?.authRecovery ?? new PopularityAuthRecovery();
    let checkedAppAdsSession = false;
    const authRequiredError = () => new AsoAuthReauthRequiredError(
      recovery.triedSignIn
        ? "Apple Search Ads rejected the session after sign-in. Run 'aso auth' to check your account access, then retry."
        : "Apple Search Ads session expired. Reauthentication is required.",
      recovery.triedSignIn
    );

    const awaitSignIn = async <T>(pending: Promise<T>): Promise<T> => {
      const signal = recovery.signal;
      let abort: (() => void) | undefined;
      try {
        if (!signal) {
          return await pending;
        }
        const stopped = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
        return await Promise.race([pending, stopped]);
      } catch (error) {
        if (signal?.aborted || error instanceof AppleRetryCooldownError) throw error;
        throw new AsoAuthReauthRequiredError(
          error instanceof Error ? error.message : "Apple Search Ads sign-in failed.",
          true
        );
      } finally {
        if (abort) signal?.removeEventListener("abort", abort);
      }
    };

    const authCooldownResult = (error: unknown, attempts = 0): PopularityAttemptResult => {
      if (recovery.signal?.aborted || !(error instanceof AppleRetryCooldownError)) throw error;
      return { statusCode: error.statusCode, retryAt: error.retryAt, data: {}, attempts };
    };

    const requestWithAuthRecovery = async (
      terms: string[],
      stage: string,
      maxAttempts?: number
    ): Promise<PopularityAttemptResult> => {
      let cookieHeader = "";
      const readCookieHeader = async () => {
        cookieHeader = await asoAuthService.getCookieHeader(APPLE_POPULARITY_URL);
        return cookieHeader;
      };
      const request = async (label: string, attempts?: number) => {
        recovery.signal?.throwIfAborted();
        const response = await requestPopularitiesWithKwsRetry(terms, cookieHeader, adamId, {
          maxAttempts: attempts,
          refreshCookieHeader: readCookieHeader,
        });
        recovery.signal?.throwIfAborted();
        logPopularityResponse(label, response.statusCode, response.data);
        return response;
      };
      const hasCooldown = (response?: PopularityAttemptResult) =>
        response?.statusCode === 429 || response?.retryAt != null;
      const requiresSignIn = async (response: PopularityAttemptResult, afterSignIn = false) => {
        if (hasCooldown(response) || isPrimaryAppIdAccessError(response.statusCode, response.data)) return false;
        if (response.requiresSignIn || isAuthFailure(response.statusCode, response.data)) return true;
        if (response.statusCode !== 503 || (!afterSignIn && checkedAppAdsSession)) return false;
        checkedAppAdsSession = true;
        return asoAuthService.isAppAdsSignInRequired();
      };
      const readCooldown = (): PopularityAttemptResult | undefined => {
        const cooldown = getPopularityRetryCooldown();
        return cooldown ? { ...cooldown, data: {}, attempts: 0 } : undefined;
      };
      recovery.signal?.throwIfAborted();
      const cooldown = readCooldown();
      if (cooldown) return cooldown;

      if (!recovery.triedSignIn && canSignIn) {
        const pending = recovery.activeSignIn?.();
        if (pending) {
          try {
            const method = await awaitSignIn(pending);
            recovery.triedSignIn = method === "credentials";
            recovery.triedRenewal ||= method === "saved-session";
          } catch (error) {
            return authCooldownResult(error);
          }
        }
      }
      let response = await readCookieHeader() ? await request(stage, maxAttempts) : undefined;
      let rejected = !response || await requiresSignIn(response);
      const shouldRenew = rejected ? canSignIn : response?.statusCode === 503 && !hasCooldown(response);
      if (shouldRenew && !recovery.triedRenewal && !recovery.triedSignIn) {
        let renewed: string | null;
        try {
          renewed = await asoAuthService.refreshSavedAppAdsSession(APPLE_POPULARITY_URL, cookieHeader);
        } catch (error) {
          return authCooldownResult(error, response?.attempts);
        }
        recovery.triedRenewal = true;
        if (renewed && await readCookieHeader()) {
          response = await request(`${stage}-post-session-refresh`, 1);
          rejected = await requiresSignIn(response, rejected);
        }
      }

      if (!rejected && response) return response;
      if (!canSignIn || recovery.triedSignIn) throw authRequiredError();

      recovery.signal?.throwIfAborted();
      const newCooldown = readCooldown();
      if (newCooldown) return newCooldown;
      try {
        await awaitSignIn(recovery.signIn());
      } catch (error) {
        return authCooldownResult(error, response?.attempts);
      }
      recovery.triedSignIn = true;
      if (!await readCookieHeader()) throw authRequiredError();
      const replay = await request(`${stage}-post-reauth`, 1);
      if (await requiresSignIn(replay, true)) throw authRequiredError();
      return replay;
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

    const response = await requestWithAuthRecovery(sanitizedKeywords, "initial");

    if (response.statusCode !== 200 || response.data.status !== "success") {
      const messageCode = firstMessageCode(response.data);
      const message = firstMessage(response.data);
      if (isPrimaryAppIdAccessError(response.statusCode, response.data)) {
        throw withAppleHttpTraceContext(
          new PrimaryAppIdAccessError(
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
            1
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
          if (isPrimaryAppIdAccessError(singleResponse.statusCode, singleResponse.data)) {
            throw new PrimaryAppIdAccessError(`Primary App ID ${adamId} is not accessible for this Apple Ads account. Choose an accessible Primary App ID and retry.`);
          }
          failure = toFailureFromResponse(keyword, singleResponse);
        } catch (error) {
          if (isAsoAuthReauthRequiredError(error) || error instanceof PrimaryAppIdAccessError ||
              error instanceof AppleRetryCooldownError || recovery.signal?.aborted) throw error;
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
