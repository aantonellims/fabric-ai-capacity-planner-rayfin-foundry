import { useCssTheme, VegaVisual } from '@microsoft/fabric-visuals';
import type { VisualizationSpec } from '@microsoft/fabric-visuals';
import { useMemo } from 'react';

import { Explain, InfoTip } from '@/components/Explain';
import { ChartKey } from '@/components/results/ChartKey';
import { BaselineNote } from '@/components/results/BaselineNote';
import { Card, Segmented } from '@/components/ui';
import type { BaselineMode } from '@/lib/advisor/baseline/mapping';
import { agentCounted, dayKey, monthKey } from '@/lib/chart-key';
import { typicalDayData, sensitivityData, monthData } from '@/lib/charts';
import { explainSingleDayLoad } from '@/lib/explain/capacity';
import { explainDayChart, explainMonthChart, explainSensitivity } from '@/lib/explain/forecast';
import { monthOf, monthSummary } from '@/lib/planner/month';
import type { PlanResult } from '@/lib/planner/plan';
import type { Scenario } from '@/lib/planner/types';
import monthSpec from '@/queries/month.json';
import sensitivitySpec from '@/queries/sensitivity.json';
import typicalDaySpec from '@/queries/typical-day.json';

const SWING_PCT = 25;

export function DayChart({
  scenario,
  plan,
  onFocus,
}: {
  scenario: Scenario;
  plan: PlanResult;
  onFocus: (sku: string) => void;
}) {
  const theme = useCssTheme();
  const { ceilingPct, percentile } = scenario.policy;
  const data = useMemo(
    () => typicalDayData(plan.curve, plan.focusSku, ceilingPct),
    [plan.curve, plan.focusSku, ceilingPct]
  );

  const options = [{ value: plan.current.sku, label: `${plan.current.sku} · current` }];
  if (plan.recommended && plan.recommended.sku !== plan.current.sku) {
    options.push({ value: plan.recommended.sku, label: `${plan.recommended.sku} · recommended` });
  }
  if (!options.some((o) => o.value === plan.focusSku)) {
    options.push({ value: plan.focusSku, label: plan.focusSku });
  }
  const withAgent = agentCounted(plan.curve);

  return (
    <Card
      title={`A day on ${plan.focusSku}`}
      description={`Median day by source, and the P${Math.round(percentile * 100)} day with AI added. DAX is smoothed over 5 minutes${withAgent ? ', the data agent over 24 hours' : ''}.`}
      actions={
        <>
          <InfoTip tip={explainDayChart(scenario, plan.focusSku, withAgent)} label="the day chart" />
          <Segmented
            legend="Capacity shown"
            hideLegend
            value={plan.focusSku}
            onChange={onFocus}
            options={options}
          />
        </>
      }
    >
      <VegaVisual
        spec={typicalDaySpec as unknown as VisualizationSpec}
        data={data}
        theme={theme}
        style={{ height: 360 }}
      />
      <ChartKey label="What the day chart shows" groups={dayKey({ curve: plan.curve, sku: plan.focusSku, ceilingPct, percentile })} />
      {scenario.baseline.spikes ? (
        <p data-explains="" className="mt-200 text-200 leading-300 text-muted-foreground">
          <BaselineNote short spikes={scenario.baseline.spikes} sku={scenario.baseline.currentSku} />
        </p>
      ) : null}
    </Card>
  );
}

const EXISTING_LOAD_NOTE: Record<BaselineMode | 'other', string> = {
  busy: 'Your existing load is its busy day, every day of the month. That is cautious.',
  typical: 'Your existing load is its typical day, every day of the month.',
  other: 'The existing load is the same every day of the month.',
};

/** How often the capacity would be over its ceiling across a month: the same simulation as the day, seen as a month. */
export function MonthChart({
  scenario,
  plan,
  loadMode = null,
  loadDay = null,
}: {
  scenario: Scenario;
  plan: PlanResult;
  /** Which day of the capacity's history the existing load stands for, when it was read from the metrics. */
  loadMode?: BaselineMode | null;
  /** The one day, as it was, the existing load is made of, when the admin chose a single day. */
  loadDay?: string | null;
}) {
  const theme = useCssTheme();
  const { ceilingPct } = scenario.policy;
  const focus = plan.metrics.find((m) => m.sku === plan.focusSku) ?? plan.current;
  const view = useMemo(() => monthOf(focus, ceilingPct), [focus, ceilingPct]);
  const data = useMemo(() => monthData(view), [view]);

  return (
    <Card
      title={`A month on ${plan.focusSku}`}
      description="30 days of a typical month, busiest first. Each bar is the peak of one day, with AI added."
      actions={<InfoTip tip={explainMonthChart(view)} label="the month chart" />}
    >
      <VegaVisual spec={monthSpec as unknown as VisualizationSpec} data={data} theme={theme} style={{ height: 360 }} />
      <ChartKey label="What the month chart shows" groups={monthKey(view)} />
      <div className="mt-300 flex flex-col gap-100">
        <p className="text-300 leading-400 font-medium text-foreground">
          {monthSummary(view)} <InfoTip tip={explainMonthChart(view)} label="the days over the ceiling" />
        </p>
        <p className="text-200 leading-300 text-muted-foreground">
          {loadDay ? (
            <>
              Your existing load is <Explain tip={explainSingleDayLoad({ label: loadDay, sku: scenario.baseline.currentSku })}>{loadDay}</Explain>, as it was, every day of the month.
            </>
          ) : (
            EXISTING_LOAD_NOTE[loadMode ?? 'other']
          )}{' '}
          The forecast does not know weekdays, so the bars are ranked, not dated.
          {scenario.baseline.spikes ? (
            <>
              {' '}
              <BaselineNote short spikes={scenario.baseline.spikes} sku={scenario.baseline.currentSku} />
            </>
          ) : null}
        </p>
      </div>
    </Card>
  );
}

export function SensitivityCard({ plan }: { plan: PlanResult }) {
  const theme = useCssTheme();
  const data = useMemo(() => sensitivityData(plan.sensitivity, SWING_PCT), [plan.sensitivity]);
  return (
    <Card
      title="What moves the peak"
      description={`How the planning peak on ${plan.focusSku} changes when one input rises or falls by ${SWING_PCT}%. Measure the longest bars first.`}
      actions={<InfoTip tip={explainSensitivity({ sku: plan.focusSku, swingPct: SWING_PCT, includesAgent: plan.sensitivity.some((row) => row.id === 'agent') })} label="the bars" />}
    >
      <VegaVisual
        spec={sensitivitySpec as unknown as VisualizationSpec}
        data={data}
        theme={theme}
        style={{ height: plan.sensitivity.length * 52 + 70 }}
      />
    </Card>
  );
}
