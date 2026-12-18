import * as http from "http";
import type { DashboardSignIn, ObserveDashboardSignIn } from "../auth-state";

export type AsoApiAppDoc = {
  appId: string;
  country: string;
  name: string;
  subtitle?: string;
  publisherName?: string;
  averageUserRating?: number;
  userRatingCount?: number;
  releaseDate?: string | null;
  currentVersionReleaseDate?: string | null;
  icon?: Record<string, unknown>;
  iconArtwork?: { url?: string; [key: string]: unknown };
  expiresAt?: string;
};

export type AsoRouteDeps = {
  parseJsonBody: <T>(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => Promise<T | null>;
  sendJson: (res: http.ServerResponse, status: number, data: unknown) => void;
  sendApiError: (
    res: http.ServerResponse,
    status: number,
    errorCode: string,
    message: string
  ) => void;
  reportDashboardError: (
    error: unknown,
    metadata: Record<string, unknown>
  ) => void;
  activeSignIn: () => DashboardSignIn | undefined;
  signInWithCredentials: (observe: ObserveDashboardSignIn) => Promise<void>;
  isTruthyQueryParam: (value: string | undefined) => boolean;
};
