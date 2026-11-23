import { clsx } from 'clsx';

import { Explain } from '@/components/Explain';
import type { KeyGroup, KeySwatch, KeyTone } from '@/lib/chart-key';

const FILL: Record<KeyTone, string> = {
  baseline: 'fill-series-baseline',
  dax: 'fill-series-dax',
  tokens: 'fill-series-tokens',
  planning: 'fill-series-planning',
  capacity: 'fill-capacity',
  ceiling: 'fill-ceiling',
};

const STROKE: Record<KeyTone, string> = {
  baseline: 'stroke-series-baseline',
  dax: 'stroke-series-dax',
  tokens: 'stroke-series-tokens',
  planning: 'stroke-series-planning',
  capacity: 'stroke-capacity',
  ceiling: 'stroke-ceiling',
};

function Swatch({ tone, swatch }: { tone: KeyTone; swatch: KeySwatch }) {
  return (
    <svg viewBox="0 0 24 12" aria-hidden="true" className="h-300 w-600 shrink-0">
      {swatch === 'bar-tint' ? (
        <rect x="4" y="1" width="16" height="10" rx="2" className={clsx(FILL[tone], 'opacity-50')} />
      ) : (
        <line
          x1="0"
          x2="24"
          y1="6"
          y2="6"
          strokeWidth={2.5}
          strokeLinecap="butt"
          strokeDasharray={swatch === 'dashed' ? '6 4' : swatch === 'dotted' ? '2 3' : undefined}
          className={STROKE[tone]}
        />
      )}
    </svg>
  );
}

/**
 * What the colours and lines of a chart stand for. It is words, not the chart's own legend, so every entry shows in
 * full whatever the width, a bar and a line are told apart by their shape, and two things of one colour (a day above
 * the ceiling and the ceiling itself) are not mistaken for one another.
 */
export function ChartKey({ label, groups }: { label: string; groups: KeyGroup[] }) {
  return (
    <div role="group" aria-label={label} className="mt-300 flex flex-col gap-100 text-200 leading-300 text-muted-foreground">
      {groups.map((group) => (
        <ul key={group.title} aria-label={group.title} className="flex flex-wrap items-center gap-x-400 gap-y-100">
          <li className="font-medium text-foreground">{group.title}</li>
          {group.entries.map((entry) => (
            <li key={entry.label} className="flex items-center gap-100">
              <Swatch tone={entry.tone} swatch={entry.swatch} />
              <span>
                {entry.label}
                {entry.value ? (
                  <>
                    {' · '}
                    {entry.tip ? (
                      <Explain tip={entry.tip} tabbable={false}>
                        {entry.value}
                      </Explain>
                    ) : (
                      entry.value
                    )}
                  </>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}
