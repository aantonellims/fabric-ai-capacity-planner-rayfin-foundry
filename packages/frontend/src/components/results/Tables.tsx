import { clsx } from 'clsx';
import { useState } from 'react';

import { Explain, InfoTip } from '@/components/Explain';
import { Badge, Button, Card, type Tone } from '@/components/ui';
import { explainBorderline, explainHeadroom, explainSkuCell, explainSkuColumn, type SkuColumn } from '@/lib/explain/forecast';
import type { Explanation } from '@/lib/explain/types';
import { SKUS, getSku, skuLabel } from '@/lib/planner/constants';
import { formatInt, formatPct } from '@/lib/planner/format';
import type { PlanResult } from '@/lib/planner/plan';
import type { Scenario, SkuMetrics, Verdict } from '@/lib/planner/types';

const VERDICT_TONE: Record<Verdict, Tone> = {
  ok: 'success',
  tight: 'warning',
  insufficient: 'danger',
};

const VERDICT_LABEL: Record<Verdict, string> = {
  ok: 'Within policy',
  tight: 'Tight',
  insufficient: 'Throttling likely',
};

const VERDICT_FILL: Record<Verdict, string> = {
  ok: 'bg-success',
  tight: 'bg-warning',
  insufficient: 'bg-destructive',
};

const BAR_MAX = 150;

function PeakBar({
  pct,
  ceilingPct,
  verdict,
  tip,
}: {
  pct: number;
  ceilingPct: number;
  verdict: Verdict;
  tip: Explanation;
}) {
  return (
    <div className="flex items-center gap-200">
      <div
        aria-hidden="true"
        className="relative h-200 w-28 shrink-0 overflow-hidden rounded-sm bg-muted"
      >
        <div
          className={clsx('h-full', VERDICT_FILL[verdict])}
          style={{ width: `${Math.min(pct / BAR_MAX, 1) * 100}%` }}
        />
        <span
          className="absolute inset-y-0 w-px bg-foreground/60"
          style={{ left: `${(ceilingPct / BAR_MAX) * 100}%` }}
        />
        <span
          className="absolute inset-y-0 w-px bg-capacity"
          style={{ left: `${(100 / BAR_MAX) * 100}%` }}
        />
      </div>
      <span className="tabular w-12 text-right text-300">
        <Explain tip={tip} tabbable={false}>
          {formatPct(pct)}
        </Explain>
      </span>
    </div>
  );
}

const th = 'px-300 py-200 text-left text-200 leading-200 font-medium text-muted-foreground';
const num = 'tabular px-300 py-200 text-right text-300';

/** A column header that says what its column is, with the “i” the keyboard reaches. */
function Head({ column, label, scenario, align = 'left' }: { column: SkuColumn; label: string; scenario: Scenario; align?: 'left' | 'right' }) {
  return (
    <th scope="col" className={`${th} ${align === 'right' ? 'text-right' : ''}`}>
      <span className={clsx('inline-flex items-center gap-100', align === 'right' && 'justify-end')}>
        {label}
        <InfoTip tip={explainSkuColumn(column, scenario)} label={`the ${label} column`} />
      </span>
    </th>
  );
}

export function SkuTable({
  scenario,
  plan,
  onFocus,
}: {
  scenario: Scenario;
  plan: PlanResult;
  onFocus: (sku: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const { metrics, current, recommended } = plan;
  const { ceilingPct } = scenario.policy;
  const dedicated = scenario.baseline.preset === 'none';
  const percentile = Math.round(scenario.policy.percentile * 100);

  const indexOf = (m: SkuMetrics) => metrics.findIndex((x) => x.sku === m.sku);
  const currentIndex = indexOf(current);
  const recommendedIndex = recommended ? indexOf(recommended) : metrics.length - 1;
  const first = showAll
    ? 0
    : Math.max(0, dedicated ? recommendedIndex - 2 : Math.min(currentIndex, recommendedIndex) - 1);
  const last = showAll
    ? metrics.length - 1
    : Math.min(metrics.length - 1, Math.max(dedicated ? recommendedIndex : currentIndex, recommendedIndex) + 2);
  const rows = metrics.slice(first, last + 1);

  return (
    <Card
      title="Capacity options"
      description="Select a row to show it in the chart above. The bar marks your ceiling and 100% of capacity."
      actions={
        <>
          <InfoTip tip={explainSkuColumn('peak', scenario)} label="the bar" />
          <Button size="sm" onClick={() => setShowAll((v) => !v)}>
            {showAll ? 'Show nearby sizes' : `Show all ${SKUS.length} sizes`}
          </Button>
        </>
      }
    >
      <div className="-mx-300 overflow-x-auto" role="region" aria-label="Capacity options table" tabIndex={0}>
        <table className="w-full min-w-[640px] border-collapse">
          <thead>
            <tr>
              <th scope="col" className={th}>
                Capacity
              </th>
              <Head column="cu" label="CU" scenario={scenario} align="right" />
              <Head column="existing" label="Existing peak" scenario={scenario} align="right" />
              <Head column="peak" label={`P${percentile} peak with AI`} scenario={scenario} />
              <Head column="days" label="Days throttled" scenario={scenario} align="right" />
              <Head column="verdict" label="Verdict" scenario={scenario} />
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => {
              const selected = m.sku === plan.focusSku;
              return (
                <tr
                  key={m.sku}
                  className={clsx('border-t border-border', selected && 'bg-accent/40')}
                >
                  <th scope="row" className="px-300 py-200 text-left text-300 font-medium">
                    <div className="flex flex-wrap items-center gap-200">
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onFocus(m.sku)}
                        className="rounded-md text-left text-primary underline-offset-4 hover:underline dark:text-brand-foreground"
                      >
                        {skuLabel(getSku(m.sku))}
                      </button>
                      {!dedicated && m.sku === current.sku ? <Badge>Current</Badge> : null}
                      {recommended && m.sku === recommended.sku ? (
                        <Badge tone="success">Recommended</Badge>
                      ) : null}
                      {plan.borderline && m.sku === plan.borderline.sku ? (
                        <Badge tone="warning">
                          <Explain tip={explainBorderline(plan.borderline, plan.runs, scenario)} tabbable={false}>
                            Borderline
                          </Explain>
                        </Badge>
                      ) : null}
                    </div>
                  </th>
                  <td className={num}>
                    <Explain tip={explainSkuCell('cu', m, scenario)} tabbable={false}>
                      {m.cus}
                    </Explain>
                  </td>
                  <td className={num}>
                    <Explain tip={explainSkuCell('existing', m, scenario)} tabbable={false}>
                      {formatPct(m.baselinePeakPct)}
                    </Explain>
                  </td>
                  <td className="px-300 py-200">
                    <PeakBar pct={m.planningPeakPct} ceilingPct={ceilingPct} verdict={m.verdict} tip={explainSkuCell('peak', m, scenario)} />
                  </td>
                  <td className={num}>
                    <Explain tip={explainSkuCell('days', m, scenario)} tabbable={false}>
                      {formatPct(m.pDelay * 100)}
                    </Explain>
                  </td>
                  <td className="px-300 py-200">
                    <Badge tone={VERDICT_TONE[m.verdict]}>
                      <Explain tip={explainSkuCell('verdict', m, scenario)} tabbable={false}>
                        {VERDICT_LABEL[m.verdict]}
                      </Explain>
                    </Badge>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-300 border-t border-border pt-300 text-300 leading-400 text-foreground">
        {headroomSentence(plan, scenario)}{' '}
        <InfoTip
          tip={explainHeadroom({
            scenario,
            focusSku: plan.focusSku,
            headroomScale: plan.headroomScale,
            headroomUsers: plan.headroomUsers,
            plannedUsers: scenario.workloads.reduce((sum, w) => sum + w.dailyActiveUsers, 0),
          })}
          label="the headroom"
        />
      </p>
    </Card>
  );
}

function headroomSentence(plan: PlanResult, scenario: Scenario): string {
  const percentile = Math.round(scenario.policy.percentile * 100);
  const { ceilingPct } = scenario.policy;
  if (plan.headroomScale <= 0) {
    return `Existing load alone already passes the ${ceilingPct}% ceiling on ${plan.focusSku}, so it has no room for AI users.`;
  }
  if (plan.headroomScale >= 64) {
    return `${plan.focusSku} absorbs more than 64 times the planned adoption within policy.`;
  }
  return `${plan.focusSku} absorbs about ${formatInt(plan.headroomUsers)} daily active users (${plan.headroomScale.toFixed(2)} times the plan) before the P${percentile} peak passes ${ceilingPct}%.`;
}
