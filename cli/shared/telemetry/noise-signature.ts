import { isTransientNetworkErrorCode, isRetryableTransientStatusCode } from "../aso-transient-error";
import { getErrorRecord, toRecord, toStatusCode, toStringValue, type AnyRecord } from "./telemetry-helpers";

const OUTAGE_WINDOW_MS = 15 * 60_000;
const RECOVERY_WINDOW_MS = 24 * 60 * 60_000;

export type NoiseSignature = { key: string; windowMs: number };

export function buildNoiseSignature(error: unknown, metadata: AnyRecord): NoiseSignature | undefined {
  const record = getErrorRecord(error);
  const hint = toRecord(metadata.telemetryHint);
  const { telemetryClassification, upstream_service, recoveryOutcome, driftKind } = metadata;
  const operation = [metadata.surface, metadata.operation, metadata.phase, upstream_service, hint?.operation];
  const status = toStatusCode(metadata.status ?? record?.status ?? record?.statusCode);

  if (
    telemetryClassification === "apple_contract_change" &&
    upstream_service === "apple-appstore" && metadata.isTerminal === false &&
    (recoveryOutcome === "recovered" || recoveryOutcome === "optional_localization_unavailable") &&
    toStringValue(driftKind)
  ) {
    return {
      key: JSON.stringify([...operation, recoveryOutcome, driftKind, status]),
      windowMs: RECOVERY_WINDOW_MS,
    };
  }
  if (telemetryClassification !== "upstream_terminal_failure") return;

  if (record?.name === "AllKeywordsFailedError") {
    const statuses = record.keywordFailureStatusCodes;
    const counts = toRecord(metadata.keywordFailureStageCounts);
    if (!Array.isArray(statuses) || !statuses.length || !counts) return;
    const stages = Object.keys(counts).filter((stage) => Number(counts[stage]) > 0).sort();
    if (!stages.length) return;
    return {
      key: JSON.stringify([...operation, stages, [...new Set(statuses)].sort()]),
      windowMs: OUTAGE_WINDOW_MS,
    };
  }

  const code = toStringValue(record?.code ?? hint?.errorCode ?? metadata.errorCode);
  if (!isRetryableTransientStatusCode(status) && !isTransientNetworkErrorCode(code)) return;
  return {
    key: JSON.stringify([...operation, status, code]),
    windowMs: OUTAGE_WINDOW_MS,
  };
}
