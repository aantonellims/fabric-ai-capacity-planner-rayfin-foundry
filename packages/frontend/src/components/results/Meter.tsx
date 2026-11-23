import { clsx } from 'clsx';
import { ChevronsRight } from 'lucide-react';

import { formatInt } from '@/lib/planner/format';

export interface MeterSegment {
  key: string;
  label: string;
  value: number;
  /** Tailwind background class for the segment. */
  className: string;
}

/** Past this the bar is cut with an arrow, so the ceiling and 100% marks stay readable. */
const MAX_SCALE_PCT = 300;

/**
 * Horizontal bar of percent-of-capacity segments with the 100% line and the planning ceiling.
 * The scale grows past 100% so an overloaded capacity is visibly overloaded.
 */
export function Meter({
  segments,
  ceilingPct,
  description,
  className,
}: {
  segments: MeterSegment[];
  ceilingPct: number;
  description: string;
  className?: string;
}) {
  const total = segments.reduce((sum, s) => sum + Math.max(s.value, 0), 0);
  const scaleMax = Math.min(MAX_SCALE_PCT, Math.max(120, Math.ceil((total * 1.05) / 10) * 10));
  const cut = total > scaleMax;
  // Clip each segment to what is left of the scale so an overloaded bar never overflows.
  const clipped = segments.reduce<number[]>((widths, segment) => {
    const before = widths.reduce((sum, value) => sum + value, 0);
    widths.push(Math.min(Math.max(segment.value, 0), Math.max(scaleMax - before, 0)));
    return widths;
  }, []);

  return (
    <div className={className}>
      <div
        role="img"
        aria-label={description}
        className="relative flex h-500 overflow-hidden rounded-md bg-muted"
      >
        {segments.map((segment, index) => (
          <div
            key={segment.key}
            className={clsx('h-full', segment.className)}
            style={{ width: `${(clipped[index] / scaleMax) * 100}%` }}
            title={`${segment.label}: ${segment.value.toFixed(0)}%`}
          />
        ))}
        <span
          aria-hidden="true"
          className="absolute inset-y-0 w-0.5 bg-ceiling"
          style={{ left: `${(ceilingPct / scaleMax) * 100}%` }}
        />
        <span
          aria-hidden="true"
          className="absolute inset-y-0 w-0.5 bg-capacity"
          style={{ left: `${(100 / scaleMax) * 100}%` }}
        />
        {cut ? (
          <ChevronsRight
            aria-hidden="true"
            className="icon-size-300 absolute inset-y-0 right-100 my-auto text-white drop-shadow"
          />
        ) : null}
      </div>
      <div className="relative mt-100 h-400 text-200 leading-200 text-muted-foreground">
        {(100 - ceilingPct) / scaleMax < 0.17 ? (
          <span
            className="absolute -translate-x-1/2 whitespace-nowrap"
            style={{ left: `${(((ceilingPct + 100) / 2 / scaleMax)) * 100}%` }}
          >
            {ceilingPct}% ceiling · 100%
          </span>
        ) : (
          <>
            <span
              className="absolute -translate-x-1/2 whitespace-nowrap"
              style={{ left: `${(ceilingPct / scaleMax) * 100}%` }}
            >
              {ceilingPct}% ceiling
            </span>
            <span
              className="absolute -translate-x-1/2 whitespace-nowrap"
              style={{ left: `${(100 / scaleMax) * 100}%` }}
            >
              100%
            </span>
          </>
        )}
        {cut ? (
          <span className="absolute right-0 whitespace-nowrap">{formatInt(total)}% →</span>
        ) : null}
      </div>
    </div>
  );
}
