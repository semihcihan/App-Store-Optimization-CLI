export type FailedKeywordStage = "popularity" | "enrichment" | "order";

export function normalizeFailedKeywordStage(stage: string): FailedKeywordStage {
  return stage === "popularity" || stage === "order" ? stage : "enrichment";
}

export interface FailedKeyword {
  keyword: string;
  stage: FailedKeywordStage;
  reasonCode: string;
  message: string;
  statusCode?: number;
  retryable: boolean;
  attempts: number;
  requestId?: string;
  retryAt?: number;
}

export function getKeywordCooldownDeadline(failure: FailedKeyword | undefined): number | null {
  if (failure?.statusCode !== 429 && failure?.statusCode !== 503) return null;
  const { retryAt } = failure;
  return retryAt != null && retryAt > 0 && Number.isFinite(new Date(retryAt).getTime())
    ? retryAt
    : null;
}
