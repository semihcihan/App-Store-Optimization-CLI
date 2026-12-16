import "./instrument";
import { notifyBugsnagError } from "../../shared/telemetry/bugsnag-shared";
import {
  classifyTelemetryError,
  withTelemetryDecisionMetadata,
} from "../../shared/telemetry/bugsnag-classifier";
import { registerNoise } from "../../shared/telemetry/noise-dedupe";
import { buildNoiseSignature } from "../../shared/telemetry/noise-signature";
import { toRecord } from "../../shared/telemetry/telemetry-helpers";
import { getErrorBugsnagMetadata } from "./bugsnag-metadata";
import { AllKeywordsFailedError } from "../keywords/keyword-failure-summary";

export function reportBugsnagError(
  error: unknown,
  metadata: Record<string, unknown> = {}
): void {
  const errorMetadata = getErrorBugsnagMetadata(error) || {};
  const mergedMetadata = { ...metadata, ...errorMetadata };
  const telemetryHint = {
    ...toRecord(metadata.telemetryHint),
    ...toRecord(errorMetadata.telemetryHint),
  };
  if (Object.keys(telemetryHint).length > 0) {
    mergedMetadata.telemetryHint = telemetryHint;
  }
  const decision = classifyTelemetryError(error, mergedMetadata);
  if (!decision.report) return;
  const reportMetadata = withTelemetryDecisionMetadata(mergedMetadata, decision);
  const signature = buildNoiseSignature(error, reportMetadata);

  let reportError = error;
  if (error instanceof AllKeywordsFailedError) {
    // The local error and CLI context include a preview of the user's keywords.
    const summary = new Error("Keyword batch failed");
    summary.name = error.name;
    const header = error.toString();
    if (error.stack?.startsWith(header)) {
      summary.stack = summary.toString() + error.stack.slice(header.length);
    }
    reportError = summary;
    delete reportMetadata.context;
    delete reportMetadata.keywordPreview;
    reportMetadata.keywordFailureStatusCodes = error.keywordFailureStatusCodes;
    reportMetadata.keywordFailureRetryable = error.keywordFailureRetryable;
  }

  notifyBugsnagError(reportError, reportMetadata, (event) => {
    if (!signature) return;
    const result = registerNoise(signature, event.app.version);
    if (!result.shouldSend) return false;
    event.addMetadata("metadata", {
      dedupeWindowMs: signature.windowMs,
      deduped_count: result.dedupedCount,
    });
  });
}
