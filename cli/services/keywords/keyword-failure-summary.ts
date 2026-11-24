import type { FailedKeyword, FailedKeywordStage } from "../../shared/aso-keyword-types";
import { withBugsnagMetadata } from "../telemetry/bugsnag-metadata";

export function summarizeFailedKeywords(failures: readonly FailedKeyword[]): string {
  if (failures.length === 0) return "none";
  const preview = failures
    .slice(0, 5)
    .map((failure) => {
      const statusSuffix = failure.statusCode != null ? `(${failure.statusCode})` : "";
      return `${failure.keyword}:${failure.reasonCode}${statusSuffix}`;
    })
    .join(", ");
  return failures.length > 5
    ? `${preview} (+${failures.length - 5} more)`
    : preview;
}

export class AllKeywordsFailedError extends Error {
  readonly keywordFailureStatusCodes: Array<number | null>;
  readonly keywordFailureRetryable: boolean[];

  constructor(failures: readonly FailedKeyword[], summary = "All keywords failed") {
    const retryAt = Math.max(0, ...failures.map((failure) => failure.retryAt ?? 0));
    const retryMessage = retryAt ? ` Retry after ${new Date(retryAt).toISOString()}.` : "";
    super(`${summary} (${failures.length}): ${summarizeFailedKeywords(failures)}${retryMessage}`);
    this.name = "AllKeywordsFailedError";
    this.keywordFailureStatusCodes = failures.map((failure) => failure.statusCode ?? null);
    this.keywordFailureRetryable = failures.map((failure) => failure.retryable);
    const keywordFailureStageCounts: Partial<Record<FailedKeywordStage, number>> = {
      popularity: 0,
      enrichment: 0,
    };
    for (const { stage } of failures) {
      keywordFailureStageCounts[stage] = (keywordFailureStageCounts[stage] ?? 0) + 1;
    }
    withBugsnagMetadata(this, { keywordFailureStageCounts });
  }
}
