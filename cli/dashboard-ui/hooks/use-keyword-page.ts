import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  apiGet,
  toActionableErrorMessage,
  type Row as RankRow,
} from "../app-helpers";
import { normalizeKeyword } from "../../domain/keywords/policy";
import type { FailedKeywordStage } from "../../shared/aso-keyword-types";
import { useLatestRead } from "./use-latest-read";

type KeywordRow = RankRow & {
  normalizedKeyword: string;
  associationId?: string;
  isBrandKeyword: boolean | null;
  isFavorite: boolean;
  notes: string;
  keywordStatus: "ok" | "pending" | "failed";
  failureStage?: FailedKeywordStage;
};

type KeywordPagePayload = {
  items: Array<
    Omit<KeywordRow, "previousPosition" | "currentPosition" | "popularity" | "normalizedKeyword"> & {
      normalizedKeyword?: string;
      popularity: number | null;
      positions?: Array<{
        appId: string;
        previousPosition: number | null;
        currentPosition: number | null;
      }>;
    }
  >;
  page: number;
  totalPages: number;
  totalCount: number;
  associatedCount: number;
  pendingCount: number;
  hasPendingAdd?: boolean;
  failedCount: number;
};

export type KeywordScope = { appId: string; instanceId?: string; country: string };
type KeywordQuery = KeywordScope & { key: string };
type KeywordPage = Omit<KeywordPagePayload, "items"> &
  KeywordQuery & { rows: KeywordRow[] };
type PageRequest = { query: KeywordQuery; page: number };
type RowEdit = {
  keyword: string;
  associationId?: string;
  changes: Partial<Pick<KeywordRow, "notes" | "isFavorite">>;
};

const EMPTY_ROWS: KeywordRow[] = [];

export function keywordRecordKey(scope: KeywordScope, keyword: string, associationId?: string): string {
  return JSON.stringify([
    scope.country,
    scope.appId,
    scope.instanceId,
    normalizeKeyword(keyword),
    associationId,
  ]);
}

export function useKeywordPage(query: KeywordQuery, enabled: boolean) {
  const [navigation, setNavigation] = useState({ key: query.key, page: 1 });
  const requestedPage = navigation.key === query.key ? navigation.page : 1;
  const [result, setResult] = useState<KeywordPage | null>(null);
  const [readStatus, setReadStatus] = useState<{
    key: string;
    page: number;
    loading: boolean;
    error?: string;
  } | null>(null);
  const active = useRef<PageRequest | null>(null);
  const inFlight = useRef<AbortSignal | null>(null);
  const { start, cancel } = useLatestRead();

  useLayoutEffect(() => {
    active.current = enabled ? { query, page: requestedPage } : null;
    setReadStatus(null);
    return () => {
      active.current = null;
      cancel();
    };
  }, [query, requestedPage, enabled, cancel]);

  const load = useCallback(
    async (request: PageRequest, quiet: boolean = false) => {
      if (quiet && inFlight.current && !inFlight.current.aborted) return;
      const { query, page } = request;
      const signal = start();
      inFlight.current = signal;
      if (!quiet) setReadStatus({ key: query.key, page, loading: true });

      try {
        const data = await apiGet<KeywordPagePayload>(
          `/api/aso/keywords?${query.key}&page=${page}`,
          signal
        );
        if (signal.aborted) return;
        const rows = (data.items ?? []).map((item): KeywordRow => {
          const position = item.positions?.find(
            (entry) => entry.appId === query.appId
          );
          return {
            keyword: item.keyword,
            normalizedKeyword: item.normalizedKeyword ?? normalizeKeyword(item.keyword),
            associationId: item.associationId,
            popularity: item.popularity ?? 0,
            difficultyScore: item.difficultyScore,
            isBrandKeyword: item.isBrandKeyword ?? null,
            isFavorite: item.isFavorite === true,
            notes: item.notes ?? "",
            appCount: item.appCount,
            addedAt: item.addedAt,
            updatedAt: item.updatedAt,
            currentPosition: position?.currentPosition ?? null,
            previousPosition: position?.previousPosition ?? null,
            keywordStatus:
              item.keywordStatus ??
              (item.difficultyScore == null ? "pending" : "ok"),
            failureStage: item.failureStage,
          };
        });
        const actualPage = Math.max(1, data.page ?? page);
        setResult({
          ...query,
          rows,
          hasPendingAdd: data.hasPendingAdd,
          page: actualPage,
          totalPages: Math.max(1, data.totalPages ?? 1),
          totalCount: Math.max(0, data.totalCount ?? rows.length),
          associatedCount: Math.max(
            0,
            data.associatedCount ?? data.totalCount ?? rows.length
          ),
          pendingCount: Math.max(
            0,
            data.pendingCount ??
              rows.filter((row) => row.keywordStatus === "pending").length
          ),
          failedCount: Math.max(
            0,
            data.failedCount ??
              rows.filter((row) => row.keywordStatus === "failed").length
          ),
        });
        setReadStatus(null);
        if (actualPage !== page)
          setNavigation({ key: query.key, page: actualPage });
      } catch (error) {
        if (signal.aborted) return;
        if (!quiet) {
          setReadStatus({
            key: query.key,
            page,
            loading: false,
            error: toActionableErrorMessage(error, "Failed to load keywords"),
          });
        }
      } finally {
        if (inFlight.current === signal) inFlight.current = null;
      }
    },
    [start]
  );

  useEffect(() => {
    setNavigation((current) =>
      current.key === query.key ? current : { key: query.key, page: 1 }
    );
    if (active.current) void load(active.current);
  }, [query, requestedPage, enabled, load]);

  const refresh = useCallback(
    (scope: KeywordScope, edit?: RowEdit): Promise<void> => {
      const request = active.current;
      const matches = (view: KeywordScope) =>
        view.appId === scope.appId &&
        view.instanceId === scope.instanceId &&
        view.country === scope.country;
      setResult((current) => {
        if (!current || !matches(current)) return current;
        if (current.key !== request?.query.key) return null;
        if (!edit) return current;

        const keyword = normalizeKeyword(edit.keyword);
        return {
          ...current,
          rows: current.rows.map((row) =>
            row.normalizedKeyword === keyword && row.associationId === edit.associationId
              ? { ...row, ...edit.changes }
              : row
          ),
        };
      });
      return request && matches(request.query)
        ? load(request)
        : Promise.resolve();
    },
    [load]
  );

  const view = result?.key === query.key ? result : null;
  const hasPendingKeywords = view?.hasPendingAdd || (view?.pendingCount ?? 0) > 0;
  useEffect(() => {
    if (!hasPendingKeywords) return;
    const interval = window.setInterval(() => {
      if (active.current) void load(active.current, true);
    }, 3000);
    return () => window.clearInterval(interval);
  }, [hasPendingKeywords, load, query, requestedPage]);

  const status =
    readStatus?.key === query.key && readStatus.page === requestedPage
      ? readStatus
      : null;

  const navigationPage = status?.error && view ? view.page : requestedPage;
  const move = (direction: -1 | 1) => {
    if (!view) return;
    if (status?.error) {
      const page = Math.min(
        view.totalPages,
        Math.max(1, view.page + direction)
      );
      if (page === requestedPage && active.current) {
        void load(active.current);
      } else {
        setNavigation({ key: query.key, page });
      }
      return;
    }
    setNavigation((current) => {
      const page = current.key === query.key ? current.page : 1;
      return {
        key: query.key,
        page: Math.min(view.totalPages, Math.max(1, page + direction)),
      };
    });
  };
  return {
    view,
    viewKey: view ? JSON.stringify([view.key, view.page]) : null,
    rows: view?.rows ?? EMPTY_ROWS,
    isLoading:
      enabled && (status?.loading ?? (!view || view.page !== requestedPage)),
    error: status?.error,
    navigationPage,
    isChangingPage:
      status?.loading === true && Boolean(view && view.page !== requestedPage),
    move,
    refresh,
  };
}
