import { useEffect, useMemo, useState } from "react";
import { apiGet, formatCalendarDate, toActionableErrorMessage } from "../app-helpers";
import { useLatestRead } from "../hooks/use-latest-read";
import { KeywordDetailDialog } from "./keyword-detail-dialog";

type KeywordHistoryPoint = {
  capturedAt: string;
  position: number;
};
type KeywordPositionHistoryPayload = {
  appId: string;
  keyword: string;
  points: KeywordHistoryPoint[];
};
type PositionHistoryHoverPoint = {
  x: number;
  y: number;
  capturedAt: string;
  position: number;
};
const POSITION_HISTORY_CHART_WIDTH = 760;
const POSITION_HISTORY_CHART_HEIGHT = 250;
const POSITION_HISTORY_RANK_MIN = 1;
const POSITION_HISTORY_RANK_MAX = 200;
const POSITION_HISTORY_RANK_TICKS = [25, 50, 75, 100, 125, 150, 175, 200];
const POSITION_HISTORY_CHART_PADDING = {
  top: 14,
  right: 44,
  bottom: 34,
  left: 18,
};

const EMPTY_POINTS: KeywordHistoryPoint[] = [];

type PositionHistoryDialogProps = {
  keyword: string;
  appId: string;
  country: string;
  displayLocale?: string;
  onClose: () => void;
};

export function PositionHistoryDialog({ keyword, appId, country, displayLocale, onClose }: PositionHistoryDialogProps) {
  const { start } = useLatestRead();
  const [result, setResult] = useState<{ points: KeywordHistoryPoint[]; error?: string } | null>(null);
  const [positionHistoryHoverPoint, setPositionHistoryHoverPoint] = useState<PositionHistoryHoverPoint | null>(null);

  useEffect(() => {
    const signal = start();
    setResult(null);
    setPositionHistoryHoverPoint(null);
    const params = new URLSearchParams({ country, appId, keyword });
    void apiGet<KeywordPositionHistoryPayload>(`/api/aso/keywords/history?${params}`, signal)
      .then((data) => {
        if (signal.aborted) return;
        const points = (data.points ?? [])
          .filter((point) => Number.isFinite(point.position))
          .map((point) => ({ capturedAt: point.capturedAt, position: Number(point.position) }));
        setResult({ points });
      })
      .catch((error) => {
        if (!signal.aborted) {
          setResult({ points: [], error: toActionableErrorMessage(error, "Failed to load position history") });
        }
      });
  }, [appId, country, keyword, start]);

  const positionHistoryLoading = result === null;
  const positionHistoryError = result?.error;
  const points = result?.points ?? EMPTY_POINTS;
  const positionHistoryChart = useMemo(() => {
    if (points.length === 0) return null;
    const sorted = [...points].sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));

    const chartWidth = POSITION_HISTORY_CHART_WIDTH;
    const chartHeight = POSITION_HISTORY_CHART_HEIGHT;
    const innerWidth =
      chartWidth -
      POSITION_HISTORY_CHART_PADDING.left -
      POSITION_HISTORY_CHART_PADDING.right;
    const innerHeight =
      chartHeight -
      POSITION_HISTORY_CHART_PADDING.top -
      POSITION_HISTORY_CHART_PADDING.bottom;

    const positions = sorted.map((point) => point.position);
    const bestPosition = Math.min(...positions);
    const worstPosition = Math.max(...positions);
    const yRange = POSITION_HISTORY_RANK_MAX - POSITION_HISTORY_RANK_MIN;
    const minTimestamp = Date.parse(sorted[0].capturedAt);
    const maxTimestamp = Date.parse(sorted[sorted.length - 1].capturedAt);
    const xRange = Math.max(1, maxTimestamp - minTimestamp);

    const projectedPoints = sorted.map((point) => {
      const timestamp = Date.parse(point.capturedAt);
      const x =
        POSITION_HISTORY_CHART_PADDING.left +
        ((timestamp - minTimestamp) / xRange) * innerWidth;
      const clampedPosition = Math.max(
        POSITION_HISTORY_RANK_MIN,
        Math.min(POSITION_HISTORY_RANK_MAX, point.position)
      );
      const y =
        POSITION_HISTORY_CHART_PADDING.top +
        ((clampedPosition - POSITION_HISTORY_RANK_MIN) / yRange) * innerHeight;
      return {
        x,
        y,
        capturedAt: point.capturedAt,
        position: point.position,
      };
    });

    const linePath = projectedPoints
      .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`)
      .join(" ");

    const yTicks = POSITION_HISTORY_RANK_TICKS.map((rank) => ({
      rank,
      y:
        POSITION_HISTORY_CHART_PADDING.top +
        ((rank - POSITION_HISTORY_RANK_MIN) / yRange) * innerHeight,
    }));

    const monthFormatter = new Intl.DateTimeFormat(displayLocale, { month: "short" });
    const firstMonthStart = Date.UTC(
      new Date(minTimestamp).getUTCFullYear(),
      new Date(minTimestamp).getUTCMonth(),
      1
    );
    const lastMonthStart = Date.UTC(
      new Date(maxTimestamp).getUTCFullYear(),
      new Date(maxTimestamp).getUTCMonth(),
      1
    );
    const monthTicks: Array<{ label: string; x: number }> = [];
    for (let cursor = firstMonthStart; cursor <= lastMonthStart; ) {
      const x =
        POSITION_HISTORY_CHART_PADDING.left +
        ((cursor - minTimestamp) / xRange) * innerWidth;
      monthTicks.push({
        label: monthFormatter.format(new Date(cursor)),
        x: Math.min(
          chartWidth - POSITION_HISTORY_CHART_PADDING.right,
          Math.max(POSITION_HISTORY_CHART_PADDING.left, x)
        ),
      });
      const nextMonth = new Date(cursor);
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
      cursor = nextMonth.getTime();
    }

    return {
      chartWidth,
      chartHeight,
      points: projectedPoints,
      linePath,
      yTicks,
      monthTicks,
      bestPosition,
      worstPosition,
    };
  }, [displayLocale, points]);

  const positionHistoryTooltip = useMemo(() => {
    if (!positionHistoryChart || !positionHistoryHoverPoint) return null;
    const dateLabel =
      formatCalendarDate(positionHistoryHoverPoint.capturedAt, displayLocale) ??
      positionHistoryHoverPoint.capturedAt;
    const rankLabel = `Rank ${positionHistoryHoverPoint.position}`;
    const width = Math.max(
      110,
      dateLabel.length * 7 + 16,
      rankLabel.length * 7 + 16
    );
    const height = 40;
    const safeTop = 4;
    const safeLeft = 4;
    const safeRight = positionHistoryChart.chartWidth - width - 4;
    const safeBottom = positionHistoryChart.chartHeight - height - 4;
    let x = positionHistoryHoverPoint.x + 12;
    if (x > safeRight) {
      x = positionHistoryHoverPoint.x - width - 12;
    }
    x = Math.max(safeLeft, Math.min(safeRight, x));
    let y = positionHistoryHoverPoint.y - height - 10;
    if (y < safeTop) {
      y = positionHistoryHoverPoint.y + 10;
    }
    y = Math.max(safeTop, Math.min(safeBottom, y));
    return {
      x,
      y,
      width,
      height,
      dateLabel,
      rankLabel,
    };
  }, [displayLocale, positionHistoryChart, positionHistoryHoverPoint]);

  return (
    <KeywordDetailDialog className="position-history-dialog-card" title="Position history" keyword={keyword} onClose={onClose}>
      {positionHistoryLoading ? (
        <p className="dialog-message">Loading history...</p>
      ) : null}
      {!positionHistoryLoading && positionHistoryError ? (
        <p className="dialog-message error">{positionHistoryError}</p>
      ) : null}
      {!positionHistoryLoading &&
      !positionHistoryError &&
      positionHistoryChart == null ? (
        <p className="dialog-message">No position history yet.</p>
      ) : null}
      {!positionHistoryLoading &&
      !positionHistoryError &&
      positionHistoryChart != null ? (
        <div className="position-history-chart-wrap">
          <div className="position-history-meta">
            <span>
              Best rank: <strong>{positionHistoryChart.bestPosition}</strong>
            </span>
            <span>
              Worst rank: <strong>{positionHistoryChart.worstPosition}</strong>
            </span>
          </div>
          <svg
            className="position-history-chart"
            viewBox={`0 0 ${positionHistoryChart.chartWidth} ${positionHistoryChart.chartHeight}`}
            role="img"
            aria-label={`Position trend for ${keyword}`}
          >
            {positionHistoryChart.yTicks.map((tick) => (
              <g key={`y-${tick.rank}`}>
                <line
                  x1={POSITION_HISTORY_CHART_PADDING.left}
                  y1={tick.y}
                  x2={
                    positionHistoryChart.chartWidth -
                    POSITION_HISTORY_CHART_PADDING.right
                  }
                  y2={tick.y}
                  className="position-history-guide-line"
                />
                <text
                  x={positionHistoryChart.chartWidth - POSITION_HISTORY_CHART_PADDING.right + 6}
                  y={tick.y}
                  className="position-history-tick-label"
                  textAnchor="start"
                  dominantBaseline="middle"
                >
                  {tick.rank}
                </text>
              </g>
            ))}
            {positionHistoryChart.monthTicks.map((tick, index) => (
              <g key={`x-${tick.label}-${index}`}>
                <line
                  x1={tick.x}
                  y1={POSITION_HISTORY_CHART_PADDING.top}
                  x2={tick.x}
                  y2={
                    positionHistoryChart.chartHeight -
                    POSITION_HISTORY_CHART_PADDING.bottom
                  }
                  className="position-history-guide-line position-history-guide-line-vertical"
                />
                <text
                  x={tick.x}
                  y={positionHistoryChart.chartHeight - POSITION_HISTORY_CHART_PADDING.bottom + 18}
                  className="position-history-tick-label"
                  textAnchor="middle"
                >
                  {tick.label}
                </text>
              </g>
            ))}
            <line
              x1={POSITION_HISTORY_CHART_PADDING.left}
              y1={
                positionHistoryChart.chartHeight -
                POSITION_HISTORY_CHART_PADDING.bottom
              }
              x2={
                positionHistoryChart.chartWidth -
                POSITION_HISTORY_CHART_PADDING.right
              }
              y2={
                positionHistoryChart.chartHeight -
                POSITION_HISTORY_CHART_PADDING.bottom
              }
              className="position-history-axis"
            />
            <path
              d={positionHistoryChart.linePath}
              className="position-history-line"
            />
            {positionHistoryChart.points.map((point) => (
              <circle
                key={`${point.capturedAt}-${point.position}`}
                cx={point.x}
                cy={point.y}
                r={4}
                className="position-history-point"
                tabIndex={0}
                onMouseEnter={() => setPositionHistoryHoverPoint(point)}
                onMouseLeave={() => setPositionHistoryHoverPoint(null)}
                onFocus={() => setPositionHistoryHoverPoint(point)}
                onBlur={() => setPositionHistoryHoverPoint(null)}
              >
                <title>
                  {`${formatCalendarDate(point.capturedAt, displayLocale) ?? point.capturedAt} • Rank ${point.position}`}
                </title>
              </circle>
            ))}
            {positionHistoryTooltip ? (
              <g className="position-history-tooltip" pointerEvents="none">
                <rect
                  x={positionHistoryTooltip.x}
                  y={positionHistoryTooltip.y}
                  width={positionHistoryTooltip.width}
                  height={positionHistoryTooltip.height}
                  rx={8}
                  ry={8}
                  className="position-history-tooltip-bg"
                />
                <text
                  x={positionHistoryTooltip.x + 8}
                  y={positionHistoryTooltip.y + 16}
                  className="position-history-tooltip-line"
                >
                  {positionHistoryTooltip.dateLabel}
                </text>
                <text
                  x={positionHistoryTooltip.x + 8}
                  y={positionHistoryTooltip.y + 32}
                  className="position-history-tooltip-line position-history-tooltip-line-rank"
                >
                  {positionHistoryTooltip.rankLabel}
                </text>
              </g>
            ) : null}
          </svg>
        </div>
      ) : null}
    </KeywordDetailDialog>
  );
}
