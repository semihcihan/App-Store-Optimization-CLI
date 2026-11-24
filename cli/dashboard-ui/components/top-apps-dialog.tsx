import { useEffect, useState } from "react";
import {
  apiGet, buildAppStoreUrl, buildTopAppRows, formatCalendarDate, formatCount, getIconUrl,
  toActionableErrorMessage, type KeywordDetails, type TopAppRow,
} from "../app-helpers";
import { useLatestRead } from "../hooks/use-latest-read";
import { KeywordDetailDialog } from "./keyword-detail-dialog";

const TOP_APPS_DIALOG_LIMIT = 10;

function OpenInNewTabIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M14 5h5v5M13 11l6-6"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="5" y="8" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}

type TopAppsDialogProps = {
  keyword: string;
  country: string;
  displayLocale?: string;
  onClose: () => void;
};

export function TopAppsDialog({ keyword, country, displayLocale, onClose }: TopAppsDialogProps) {
  const { start } = useLatestRead();
  const [result, setResult] = useState<{ rows: TopAppRow[]; error?: string } | null>(null);

  useEffect(() => {
    const signal = start();
    setResult(null);
    const params = new URLSearchParams({ country, keyword, limit: String(TOP_APPS_DIALOG_LIMIT) });
    void apiGet<KeywordDetails>(`/api/aso/top-apps?${params}`, signal)
      .then((data) => {
        if (!signal.aborted) setResult({ rows: buildTopAppRows(data) });
      })
      .catch((error) => {
        if (!signal.aborted) {
          setResult({ rows: [], error: toActionableErrorMessage(error, "Failed to load top apps") });
        }
      });
  }, [country, keyword, start]);

  const topAppsLoading = result === null;
  const topAppsError = result?.error;
  const topAppsRows = result?.rows ?? [];
  return (
    <KeywordDetailDialog className="top-apps-dialog-card" title="Top apps" keyword={keyword} onClose={onClose}>
      {topAppsLoading ? <p className="dialog-message">Loading top apps...</p> : null}
      {!topAppsLoading && topAppsError ? <p className="dialog-message error">{topAppsError}</p> : null}
      {!topAppsLoading && !topAppsError && topAppsRows.length === 0 ? (
        <p className="dialog-message">No app data found for this keyword.</p>
      ) : null}
      {!topAppsLoading && !topAppsError && topAppsRows.length > 0 ? (
        <div className="top-apps-list" role="list" aria-label={`Top apps for ${keyword}`}>
          {topAppsRows.map((app) => {
            const iconUrl = getIconUrl(app);
            const subtitle = app.subtitle?.trim();
            const appStoreUrl = buildAppStoreUrl(app.appId, country);
            const releaseDate = formatCalendarDate(app.releaseDate, displayLocale) || "-";
            const lastUpdateDate =
              formatCalendarDate(app.currentVersionReleaseDate, displayLocale) || "-";
            const ratingValue =
              typeof app.averageUserRating === "number"
                ? new Intl.NumberFormat(displayLocale, {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  }).format(app.averageUserRating)
                : "-";
            const metricPairs: Array<{
              label: string;
              value: string;
              pairClassName?: string;
              tooltip?: string;
            }> = [
              {
                label: "RATING",
                value: ratingValue,
                pairClassName: "top-app-metric-pair-rating",
              },
              {
                label: "RATINGS",
                value:
                  typeof app.userRatingCount === "number"
                    ? formatCount(app.userRatingCount, displayLocale)
                    : "-",
              },
              {
                label: "DOWNLOADS",
                value: app.lastMonthDownloads ?? "N/A",
                tooltip: "Estimated downloads in the last 30 days",
              },
              {
                label: "REVENUE",
                value: app.lastMonthRevenue ?? "N/A",
                tooltip: "Estimated revenue in the last 30 days",
              },
              { label: "FIRST RELEASE", value: releaseDate },
              { label: "LAST UPDATE", value: lastUpdateDate },
            ];
            return (
              <article className="top-app-row" key={`${keyword}-${app.rank}-${app.appId}`} role="listitem">
                <span className="top-app-order">{app.rank}</span>
                <div className="top-app-card">
                  <div className="top-app-main">
                    <div className="top-app-media">
                      {iconUrl ? (
                        <img src={iconUrl} alt="" loading="lazy" className="top-app-icon" />
                      ) : (
                        <span className="top-app-icon-fallback">
                          {(app.name?.trim().charAt(0) || "?").toUpperCase()}
                        </span>
                      )}
                    </div>
                    <div className="top-app-content">
                      <h3 className="top-app-name">{app.name ?? app.appId}</h3>
                      <p className={subtitle ? "top-app-subtitle" : "top-app-subtitle muted"}>
                        {subtitle || "No subtitle available"}
                      </p>
                    </div>
                    <div className="top-app-side">
                      <div className="top-app-metrics-inline" role="group" aria-label="App metrics">
                        {metricPairs.map((metric) => (
                          <div className="top-app-metric-entry" key={metric.label}>
                            <div
                              className={`top-app-metric-pair${metric.pairClassName ? ` ${metric.pairClassName}` : ""}`}
                            >
                              <span className="top-app-metric-label" title={metric.tooltip}>
                                {metric.label}
                              </span>
                              <span className="top-app-metric-value" title={metric.tooltip}>
                                {metric.value}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                      <div className="top-app-actions">
                        <a
                          href={appStoreUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ui-btn ui-btn--outline ui-btn--sm top-app-store-button"
                          aria-label="Open in App Store"
                          title="Open in App Store"
                        >
                          <OpenInNewTabIcon />
                        </a>
                      </div>
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : null}
    </KeywordDetailDialog>
  );
}
