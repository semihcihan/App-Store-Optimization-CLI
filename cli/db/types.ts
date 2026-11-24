import type { KeywordMatchType } from "../shared/aso-keyword-match";
import type { FailedKeywordStage } from "../shared/aso-keyword-types";

export interface StoredApp {
  id: string;
  name: string;
}

export type OwnedAppKind = "owned" | "research";

export interface StoredOwnedApp {
  id: string;
  instanceId: string;
  kind: OwnedAppKind;
  name: string;
  averageUserRating: number | null;
  userRatingCount: number | null;
  previousAverageUserRating: number | null;
  previousUserRatingCount: number | null;
  icon?: Record<string, unknown>;
  expiresAt: string | null;
  lastFetchedAt: string | null;
}

export interface StoredAsoKeyword {
  keyword: string;
  normalizedKeyword: string;
  country: string;
  popularity: number;
  difficultyScore: number | null;
  minDifficultyScore: number | null;
  isBrandKeyword: boolean | null;
  appCount: number | null;
  keywordMatch: KeywordMatchType | null;
  orderedAppIds: string[];
  createdAt: string;
  updatedAt: string;
  orderExpiresAt: string;
  popularityExpiresAt: string;
}

export interface StoredAsoKeywordFailure {
  country: string;
  normalizedKeyword: string;
  keyword: string;
  status: "failed";
  stage: FailedKeywordStage;
  reasonCode: string;
  message: string;
  statusCode: number | null;
  retryable: boolean;
  attempts: number;
  requestId: string | null;
  updatedAt: string;
}

export interface StoredAsoApp {
  appId: string;
  name: string;
  subtitle?: string;
  publisherName?: string;
  averageUserRating: number;
  userRatingCount: number;
  releaseDate?: string | null;
  currentVersionReleaseDate?: string | null;
  icon?: Record<string, unknown>;
  iconArtwork?: { url?: string; [key: string]: unknown };
  additionalLocalizations?: Record<string, { name: string; subtitle?: string }>;
  expiresAt?: string;
  country: string;
}

export interface StoredSensorTowerAppMetrics {
  appId: string;
  lastMonthDownloads: string;
  lastMonthRevenue: string;
  fetchedAt: string;
}

export interface StoredAppKeyword {
  appId: string;
  keyword: string;
  country: string;
  isFavorite: boolean;
  notes: string;
  previousPosition: number | null;
  addedAt?: string;
}

export interface StoredAppKeywordPositionHistoryPoint {
  appId: string;
  keyword: string;
  country: string;
  position: number | null;
  capturedAt: string;
}

export interface AsoDbSchema {
  ownedApps: StoredOwnedApp[];
  asoKeywords: Record<string, StoredAsoKeyword>;
  asoApps: Record<string, StoredAsoApp>;
  sensorTowerAppMetrics: Record<string, StoredSensorTowerAppMetrics>;
  appKeywords: StoredAppKeyword[];
}
