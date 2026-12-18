import type { KeywordMatchType } from "../../../shared/aso-keyword-match";

export interface AsoAppDocIcon {
  template?: string;
  width?: number;
  height?: number;
  backgroundColor?: { red: number; green: number; blue: number };
  [key: string]: unknown;
}

export interface AsoAppDocIconArtwork {
  url?: string;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export type AsoAppLocalization = {
  name: string;
  subtitle?: string;
};

export interface AsoAppDoc {
  appId: string;
  country: string;
  name: string;
  subtitle?: string;
  publisherName?: string;
  isArcade?: boolean;
  // Undefined means Apple's payload did not carry the field; 0 means Apple said 0.
  averageUserRating?: number;
  userRatingCount?: number;
  releaseDate?: string | null;
  currentVersionReleaseDate?: string | null;
  icon?: AsoAppDocIcon;
  iconArtwork?: AsoAppDocIconArtwork;
  additionalLocalizations?: Record<string, AsoAppLocalization>;
  expiresAt?: string;
}

export interface AsoKeywordRecord {
  keyword: string;
  normalizedKeyword: string;
  country: string;
  popularity: number;
  difficultyScore: number;
  minDifficultyScore: number;
  isBrandKeyword: boolean | null;
  appCount: number;
  keywordMatch: KeywordMatchType;
  orderedAppIds: string[];
  createdAt: string;
  updatedAt: string;
  orderExpiresAt: string;
  popularityExpiresAt: string;
  sourceVersion?: string;
}

export interface AsoCacheRepository {
  getByKeywords(params: {
    country: string;
    keywords: string[];
  }): Promise<{ hits: AsoKeywordRecord[]; misses: string[] }>;
  upsertMany(params: {
    country: string;
    items: Array<{
      keyword: string;
      popularity: number;
      popularityExpiresAt?: string;
      difficultyScore: number;
      minDifficultyScore: number;
      isBrandKeyword?: boolean | null;
      appCount: number;
      keywordMatch: KeywordMatchType;
      orderedAppIds: string[];
    }>;
    appDocs?: AsoAppDoc[];
  }): Promise<AsoKeywordRecord[]>;
  getAppDocs?(params: {
    country: string;
    appIds: string[];
  }): Promise<AsoAppDoc[]>;
}
