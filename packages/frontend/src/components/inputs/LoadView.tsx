import { Explain, InfoTip } from '@/components/Explain';
import { FuamRefreshLink } from '@/components/flow/FuamRefreshLink';
import { Badge } from '@/components/ui';
import { useDataSource } from '@/hooks/source.context';
import { describeAge } from '@/lib/advisor/baseline';
import type { BaselineQuality, CapacityBaseline } from '@/lib/advisor/contracts';
import {
  explainAge,
  explainCoverage,
  explainHour,
  explainHourlyAverage,
  explainHourlyBusyDay,
  explainSizeChange,
  explainSpikes,
  explainThrottled,
  type DaySelection,
  type ReadingScope,
} from '@/lib/explain/capacity';
import type { Explanation } from '@/lib/explain/types';
import { FUAM_PIPELINE } from '@/lib/flow/fuam';
import { formatLocalTime, formatOffset } from '@/lib/flow/time';
import { SKUS } from '@/lib/planner/constants';
import { formatHour, formatPct } from '@/lib/planner/format';
import type { SpikeReport } from '@/lib/planner/types';

/** What the bars and the line of `HourlyChart` stand for, and where each comes from. */
export function ChartLegend({
  days,
  sku,
  selection,
  single = false,
  spikes,
}: {
  days: number;
  sku: string;
  selection?: DaySelection;
  /** One day as it was: there are bars and no line. */
  single?: boolean;
  /** The spikes of the days the chart is made from, with the baseline it is made as: the bars hold their spread when the baseline keeps their consumption. */
  spikes?: SpikeReport | null;
}) {
  return (
    <ul className="mt-100 flex flex-wrap gap-x-400 gap-y-100 text-200 leading-200 text-muted-foreground">
      <li className="flex items-center gap-100">
        <span aria-hidden="true" className="size-200 rounded-sm bg-series-baseline" />
        {single ? 'Utilization by hour' : 'Average by hour'}
        <InfoTip tip={explainHourlyAverage(single ? 1 : days, sku, selection, spikes)} />
      </li>
      {single ? null : (
        <li className="flex items-center gap-100">
          <span aria-hidden="true" className="h-100-nudge w-400 rounded-sm bg-ceiling" />
          Busy day (P95)
          <InfoTip tip={explainHourlyBusyDay(days, sku, selection, spikes)} />
        </li>
      )}
    </ul>
  );
}

function niceMax(value: number): number {
  const steps = [5, 10, 20, 25, 40, 50, 75, 100, 125, 150, 200, 300, 500, 1000];
  return steps.find((step) => step >= value) ?? Math.ceil(value / 100) * 100;
}

// Drawn at about the width it is shown at in the flow's column, so the labels keep their size instead of shrinking with the page.
const CHART = { width: 420, height: 152, left: 38, right: 8, top: 10, bottom: 24 } as const;

/** The 24 hourly averages as bars and the busy-day (P95) values as a line; one day as it was is bars alone. Each hour explains itself to a pointer. */
export function HourlyChart({
  avg,
  p95,
  sku,
  days,
  selection,
  single = false,
  spikes,
}: {
  avg: number[];
  p95: number[];
  sku: string;
  days: number;
  selection?: DaySelection;
  /** One day as it was: the bars are its hours, and there is no busy-day line. */
  single?: boolean;
  /** As for `ChartLegend`. */
  spikes?: SpikeReport | null;
}) {
  const plotWidth = CHART.width - CHART.left - CHART.right;
  const plotHeight = CHART.height - CHART.top - CHART.bottom;
  const yMax = niceMax(Math.max(...avg, ...p95, 0));
  const y = (value: number) => CHART.top + plotHeight - (Math.min(Math.max(value, 0), yMax) / yMax) * plotHeight;
  const step = plotWidth / 24;
  const center = (hour: number) => CHART.left + hour * step + step / 2;
  const peak = Math.max(...(single ? avg : p95));
  const peakHour = (single ? avg : p95).indexOf(peak);
  const floor = y(0);

  return (
    <div className="relative">
      {/* The keyboard meets the explanations in the legend below; each hour is also one for the pointer. */}
      <div aria-hidden="true" className="absolute inset-0">
        {avg.map((value, hour) => (
          <Explain
            key={hour}
            tabbable={false}
            plain
            tip={explainHour({ hour, avgPct: value, busyPct: single ? null : (p95[hour] ?? 0), sku, days, selection, spikes })}
            className="absolute inset-y-0 hover:bg-foreground/5"
            style={{ left: `${((CHART.left + hour * step) / CHART.width) * 100}%`, width: `${(step / CHART.width) * 100}%` }}
          >
            {null}
          </Explain>
        ))}
      </div>
      <ChartSvg
        avg={avg}
        p95={p95}
        sku={sku}
        yMax={yMax}
        y={y}
        step={step}
        center={center}
        floor={floor}
        peak={peak}
        peakHour={peakHour}
        day={single ? (selection?.label ?? 'one day') : null}
      />
    </div>
  );
}

function ChartSvg({
  avg,
  p95,
  sku,
  yMax,
  y,
  step,
  center,
  floor,
  peak,
  peakHour,
  day,
}: {
  avg: number[];
  p95: number[];
  sku: string;
  yMax: number;
  y: (value: number) => number;
  step: number;
  center: (hour: number) => number;
  floor: number;
  peak: number;
  peakHour: number;
  /** The one day the bars are of, or null for an average with a busy-day line. */
  day: string | null;
}) {
  return (
    <svg
      viewBox={`0 0 ${CHART.width} ${CHART.height}`}
      role="img"
      aria-label={
        day === null
          ? `Hourly utilization of ${sku}: the average of each hour as bars and the busy day as a line. The busy day peaks at ${formatPct(peak, 1)} at ${formatHour(peakHour)}.`
          : `Hourly utilization of ${sku} on ${day}, one bar for each hour. The day peaks at ${formatPct(peak, 1)} at ${formatHour(peakHour)}.`
      }
      className="h-auto w-full"
    >
      {[0, yMax / 2, yMax].map((tick) => (
        <g key={tick}>
          <line x1={CHART.left} x2={CHART.width - CHART.right} y1={y(tick)} y2={y(tick)} strokeWidth={1} className="stroke-border" />
          <text x={CHART.left - 6} y={y(tick)} textAnchor="end" dominantBaseline="middle" className="fill-muted-foreground text-100">
            {formatPct(tick, Number.isInteger(tick) ? 0 : 1)}
          </text>
        </g>
      ))}
      {yMax > 100 ? (
        <line x1={CHART.left} x2={CHART.width - CHART.right} y1={y(100)} y2={y(100)} strokeWidth={1} strokeDasharray="4 3" className="stroke-capacity" />
      ) : null}
      {avg.map((value, hour) => (
        <rect
          key={hour}
          x={CHART.left + hour * step + 2}
          y={y(value)}
          width={step - 4}
          height={Math.max(floor - y(value), 0)}
          rx={1.5}
          className="fill-series-baseline"
        />
      ))}
      {day === null ? (
        <polyline
          points={p95.map((value, hour) => `${center(hour)},${y(value)}`).join(' ')}
          fill="none"
          strokeWidth={2}
          strokeLinejoin="round"
          className="stroke-ceiling"
        />
      ) : null}
      {day === null
        ? p95.map((value, hour) => <circle key={hour} cx={center(hour)} cy={y(value)} r={2.5} className="fill-ceiling" />)
        : null}
      {[0, 3, 6, 9, 12, 15, 18, 21].map((hour) => (
        <text key={hour} x={center(hour)} y={CHART.height - 8} textAnchor="middle" className="fill-muted-foreground text-100">
          {String(hour).padStart(2, '0')}
        </text>
      ))}
      {yMax > 100 ? (
        // Drawn last, with a halo, so the line and its points never run through the words.
        <text
          x={CHART.width - CHART.right}
          y={y(100) - 4}
          textAnchor="end"
          strokeWidth={3}
          strokeLinejoin="round"
          paintOrder="stroke"
          className="fill-capacity stroke-card text-100"
        >
          100% of {sku}
        </text>
      ) : null}
    </svg>
  );
}

/**
 * What the reading could and could not cover: how old it is, how complete, what was left out. Each chip says how it is worked out.
 * They are counted over all of the reading, not over the days picked within it, and say so.
 */
export function QualityChips({
  quality,
  sku,
  offsetHours,
  span,
  picked = false,
}: {
  quality: BaselineQuality;
  sku: string;
  offsetHours: number;
  /** The reading they are counted over. */
  span: CapacityBaseline['window'];
  /** Days can be picked within the reading and the chart follows the pick: these figures do not. */
  picked?: boolean;
}) {
  const source = useDataSource();
  const scope: ReadingScope = { ...span, offsetHours, picked };
  const ageTip = explainAge(quality, source);
  const chips: { key: string; tone: 'success' | 'warning' | 'danger' | 'info' | 'neutral'; text: string; tip: Explanation }[] = [];
  if (quality.stale && quality.ageHours !== null) {
    chips.push({ key: 'stale', tone: 'warning', text: `Data is ${describeAge(quality.ageHours)} old`, tip: ageTip });
  } else if (quality.ageHours !== null) {
    chips.push(
      quality.ageHours <= 6
        ? { key: 'fresh', tone: 'success', text: 'Up to date', tip: ageTip }
        : { key: 'age', tone: 'neutral', text: `Newest reading ${describeAge(quality.ageHours)} ago`, tip: ageTip }
    );
  }
  chips.push({
    key: 'coverage',
    tone: quality.flags.includes('sparse') ? 'warning' : 'neutral',
    text: `Coverage ${formatPct(quality.coveragePct)}`,
    tip: explainCoverage(quality, scope),
  });
  if (quality.outliersExcluded > 0) {
    chips.push({
      key: 'outliers',
      tone: 'warning',
      text: `${quality.outliersExcluded} ${quality.outliersExcluded === 1 ? 'spike' : 'spikes'} excluded`,
      tip: explainSpikes(quality, scope),
    });
  }
  if (quality.throttledMinutes > 0) {
    chips.push({ key: 'throttled', tone: 'danger', text: `Throttled ${Math.round(quality.throttledMinutes)} min`, tip: explainThrottled(quality, scope) });
  }
  if ((quality.rejectedMinutes ?? 0) > 0) {
    chips.push({ key: 'rejected', tone: 'danger', text: `Requests rejected ${Math.round(quality.rejectedMinutes ?? 0)} min`, tip: explainThrottled(quality, scope) });
  }
  if (quality.flags.includes('sku-changed')) {
    chips.push({ key: 'sku', tone: 'info', text: `Size changed, converted to ${sku}`, tip: explainSizeChange({ sku, sampledCu: quality.samplingSkuCu, changed: true }) });
  } else if (quality.samplingSkuCu !== null) {
    const sampled = SKUS.find((s) => s.cus === quality.samplingSkuCu);
    if (sampled && sampled.name !== sku) {
      chips.push({ key: 'sku', tone: 'info', text: `Read on ${sampled.name}, shown as ${sku}`, tip: explainSizeChange({ sku, sampledCu: quality.samplingSkuCu, changed: false }) });
    }
  }

  return (
    <div className="flex flex-col gap-100">
      {picked ? (
        <p data-explains="" className="text-200 leading-300 text-muted-foreground">
          These figures cover all {span.days} days read, not only the days you pick below.
        </p>
      ) : null}
      <ul aria-label="Quality of the reading" className="flex flex-wrap gap-100">
        {chips.map((chip) => (
          <li key={chip.key}>
            <Badge tone={chip.tone}>
              <Explain tip={chip.tip}>{chip.text}</Explain>
            </Badge>
          </li>
        ))}
      </ul>
      {quality.newestTimepoint ? (
        <p className="text-200 leading-200 text-muted-foreground">
          Newest reading {formatLocalTime(Date.parse(quality.newestTimepoint), offsetHours)} ({formatOffset(offsetHours)}).
          {quality.flags.includes('sparse') ? ' Hours without readings (a paused capacity writes none) are left out of the averages, not counted as no use.' : ''}{' '}
          <InfoTip tip={ageTip} label="the newest reading" />
        </p>
      ) : null}
      {source === 'fuam' && (quality.stale || (quality.ageHours !== null && quality.ageHours > 6)) ? (
        <p className="text-200 leading-300 text-muted-foreground">
          FUAM holds nothing newer than this, and the planner cannot refresh it.{' '}
          <FuamRefreshLink fallback={`Run ${FUAM_PIPELINE} in FUAM, then read again.`} />
        </p>
      ) : null}
    </div>
  );
}
