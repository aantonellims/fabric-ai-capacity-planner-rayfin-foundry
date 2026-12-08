import { ArrowRight, CircleCheck, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import { DisclaimerNote } from '@/components/Disclaimer';
import { Explain, InfoTip } from '@/components/Explain';
import { Badge, Button, Card, type Tone } from '@/components/ui';
import {
  explainAddedAverage,
  explainAddedPeak,
  explainAgentShare,
  explainBorderline,
  explainConfidence,
  explainFreeToday,
  explainMeter,
  explainPeakSentence,
  explainRecommendation,
  explainThrottlingRisk,
} from '@/lib/explain/forecast';
import type { Explanation } from '@/lib/explain/types';
import { explainPolicyField } from '@/lib/explain/usage';
import { scoreConfidence, type Confidence, type ConfidenceLevel } from '@/lib/flow/confidence';
import { describeBorderline } from '@/lib/planner/borderline';
import { formatCu, formatInt, formatPct } from '@/lib/planner/format';
import type { PlanResult } from '@/lib/planner/plan';
import { dailyQuestions } from '@/lib/planner/scenario';
import type { Scenario, Verdict } from '@/lib/planner/types';

import { Meter } from './Meter';
import { BaselineNote } from './BaselineNote';

const CONFIDENCE: Record<PlanResult['confidence'], { label: string; tone: Tone }> = {
  starter: { label: 'Not calibrated', tone: 'warning' },
  mixed: { label: 'Partly calibrated', tone: 'info' },
  calibrated: { label: 'Calibrated', tone: 'success' },
};

const LEVEL: Record<ConfidenceLevel, { tone: Tone }> = {
  high: { tone: 'success' },
  medium: { tone: 'info' },
  low: { tone: 'warning' },
};

const VERDICT_TONE: Record<Verdict, Tone> = {
  ok: 'success',
  tight: 'warning',
  insufficient: 'danger',
};

function Kpi({
  label,
  value,
  children,
  tone,
  tip,
}: {
  label: string;
  value: ReactNode;
  children?: ReactNode;
  tone?: Tone;
  /** Where the figure comes from and how it is worked out: beside the label, and under the pointer on the figure. */
  tip: Explanation;
}) {
  // Each card takes the three rows of its row of cards (label, figure, line under it) from the grid, so that the figures stand on one line
  // however many lines a label needs.
  return (
    <div data-explains="" className="row-span-3 grid min-w-0 grid-rows-subgrid gap-y-100 rounded-xl border border-border bg-card p-400">
      <div className="flex items-center gap-100">
        <p className="text-200 leading-200 font-medium text-muted-foreground">{label}</p>
        <InfoTip tip={tip} label={label} />
      </div>
      <p
        className={`tabular text-hero-700 leading-hero-700 font-semibold ${
          tone === 'danger'
            ? 'text-destructive'
            : tone === 'warning'
              ? 'text-warning'
              : 'text-foreground'
        }`}
      >
        <Explain tip={tip} tabbable={false}>
          {value}
        </Explain>
      </p>
      <div className="text-200 leading-200 text-muted-foreground">{children}</div>
    </div>
  );
}

export function VerdictBanner({
  scenario,
  plan,
  pending,
  confidence: flowConfidence,
  onCalibrate,
  onCountAgent,
}: {
  scenario: Scenario;
  plan: PlanResult;
  pending: boolean;
  /** How far the forecast can be trusted, from what it rests on. Without it the planner's own label is shown. */
  confidence?: Confidence;
  onCalibrate: () => void;
  /** Takes the admin to the choice of counting the data agent's own cost. */
  onCountAgent?: () => void;
}) {
  const { current, recommended, added } = plan;
  const { ceilingPct } = scenario.policy;
  const percentile = Math.round(scenario.policy.percentile * 100);
  const dedicated = scenario.baseline.preset === 'none';
  const scored = flowConfidence ? scoreConfidence(flowConfidence, plan) : null;
  const confidence = scored ? { label: `Confidence: ${scored.level} (${scored.score}/100)`, tone: LEVEL[scored.level].tone } : CONFIDENCE[plan.confidence];
  // The data agent's own tokens are billed too, but only when the plan counts them.
  const countsAgent = scenario.workloads.some((w) => w.mode === 'data-agent' && w.agentOnThisCapacity);
  // A pilot is only worth suggesting while there is something it would add.
  const suggestPilot = flowConfidence ? flowConfidence.next !== null : plan.confidence !== 'calibrated';
  // Where the data agent's share comes from, said only when it is not firm.
  const splitNote = flowConfidence
    ? flowConfidence.splitNote
    : plan.confidence !== 'calibrated'
      ? 'The data agent cost is not measured on real questions: confirm this split with a pilot.'
      : null;
  // CU left under the ceiling at the busiest hour of the existing load, before AI.
  const freeCu = (current.cus * (ceilingPct - current.baselinePeakPct)) / 100;

  let headline: ReactNode;
  let detail: string;
  let tone: Tone = 'success';

  if (!recommended) {
    headline = 'Beyond a single capacity';
    detail = `Even F2048 would exceed the ${ceilingPct}% ceiling. Split the workload across capacities or reduce its scope.`;
    tone = 'danger';
  } else if (dedicated) {
    headline = `Start with ${recommended.sku}`;
    detail = `Smallest capacity where the P${percentile} peak stays under ${ceilingPct}% and throttling is unlikely.`;
  } else if (recommended.sku === current.sku) {
    headline = `${current.sku} is enough`;
    detail = `Stay on ${current.sku}. With AI the P${percentile} peak reaches ${formatPct(current.planningPeakPct)} of ${current.sku}, under your ${ceilingPct}% ceiling.`;
  } else {
    tone = current.verdict === 'insufficient' ? 'danger' : 'warning';
    headline = (
      <span className="inline-flex items-center gap-200">
        {current.sku}
        <ArrowRight aria-hidden="true" className="icon-size-500" />
        {recommended.sku}
      </span>
    );
    detail = `Upscale to ${recommended.sku}. On ${current.sku} the P${percentile} peak with AI reaches ${formatPct(current.planningPeakPct)}${
      current.baselinePeakPct > 0 ? ` (${formatPct(current.baselinePeakPct)} today)` : ''
    }, above your ${ceilingPct}% ceiling. ${recommended.sku} is the smallest capacity that stays under it without throttling risk.`;
  }

  const tokensShare =
    added.interactiveCuSecondsPerDay + added.backgroundCuSecondsPerDay > 0
      ? added.backgroundCuSecondsPerDay /
        (added.interactiveCuSecondsPerDay + added.backgroundCuSecondsPerDay)
      : 0;
  const peakRise = Math.max(0, current.planningPeakPct - current.baselinePeakPct);
  const Icon = tone === 'success' ? CircleCheck : TriangleAlert;
  const questionsPlanned = dailyQuestions(scenario);
  const meterSegments = [
    {
      key: 'existing',
      label: 'Existing load at its peak',
      value: current.baselinePeakPct,
      className: 'bg-series-baseline',
    },
    {
      key: 'ai',
      label: 'Added by AI at the planning peak',
      value: peakRise,
      className: 'bg-series-dax',
    },
  ];

  return (
    <div className="flex flex-col gap-400" aria-busy={pending}>
      <Card className={pending ? 'opacity-70 transition-opacity' : 'transition-opacity'}>
        <div className="grid gap-600 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-300">
            <div className="flex flex-wrap items-center gap-200">
              <p className="text-200 leading-200 font-semibold tracking-wider text-muted-foreground uppercase">
                Recommendation
              </p>
              <InfoTip tip={explainRecommendation({ scenario, currentSku: current.sku, dedicated, runs: plan.runs })} label="the recommendation" />
              <Badge tone={confidence.tone}>
                <Explain tip={explainConfidence(flowConfidence, confidence.label, scored)}>{confidence.label}</Explain>
              </Badge>
              {pending ? (
                <Badge tone="neutral">
                  <span role="status">Updating forecast…</span>
                </Badge>
              ) : null}
            </div>
            <h2 className="font-heading text-hero-800 leading-hero-800 font-bold text-foreground">
              <span className="inline-flex items-center gap-300">
                <Icon
                  aria-hidden="true"
                  className={`icon-size-600 shrink-0 ${
                    tone === 'success'
                      ? 'text-success'
                      : tone === 'danger'
                        ? 'text-destructive'
                        : 'text-warning'
                  }`}
                />
                {headline}
              </span>
            </h2>
            <p className="text-300 leading-400 text-muted-foreground">
              {detail}
              {recommended ? (
                <>
                  {' '}
                  <InfoTip tip={explainPeakSentence({ scenario, current, runs: plan.runs })} label="the peak figures" />
                </>
              ) : null}
            </p>
            {plan.borderline ? (
              <p data-explains="" className="rounded-lg bg-warning/10 px-300 py-200 text-200 leading-300 text-foreground">
                <strong className="font-semibold">Borderline.</strong> {describeBorderline(plan.borderline, scenario.policy.percentile)}{' '}
                <InfoTip tip={explainBorderline(plan.borderline, plan.runs, scenario)} label="why this is borderline" />
              </p>
            ) : null}
            {added.onDemandCuSecondsPerDay !== undefined ? (
              <p data-explains="" className="rounded-lg bg-accent px-300 py-200 text-200 leading-300 text-foreground">
                <strong className="font-semibold">Data agent billed on demand.</strong> Its {formatInt(Math.round(added.onDemandCuSecondsPerDay))} CU-seconds a day are not on this capacity: they are in none of the load or peak figures
                (on-demand billing is a preview). The DAX it writes still is.
              </p>
            ) : null}
            {scenario.baseline.spikes && (scenario.baseline.spikes.material || scenario.baseline.spikes.mode === 'kept') ? (
              <p
                data-explains=""
                className={`rounded-lg px-300 py-200 text-200 leading-300 text-foreground ${scenario.baseline.spikes.mode === 'kept' ? 'bg-accent' : 'bg-warning/10'}`}
              >
                <strong className="font-semibold">Existing load.</strong> <BaselineNote spikes={scenario.baseline.spikes} sku={scenario.baseline.currentSku} />
              </p>
            ) : null}
            <p data-explains="" className="text-200 leading-300 text-muted-foreground">
              {plan.aiMarginPct > 0
                ? `Sized with a ${formatPct(plan.aiMarginPct)} margin on the AI’s CU-seconds, so each AI figure includes it.`
                : 'No margin on the AI’s CU-seconds: the forecast uses the cost as it was measured or typed.'}{' '}
              <InfoTip tip={explainPolicyField('aiMarginPct', plan.aiMarginPct)} label="the margin on the AI’s CU-seconds" />
            </p>
            {!countsAgent ? (
              <p className="rounded-lg bg-accent px-300 py-200 text-200 leading-300 text-accent-foreground">
                This counts the DAX queries the questions run. The data agent’s own token cost is not included.
                {onCountAgent ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      onClick={onCountAgent}
                      className="font-medium underline underline-offset-2 hover:no-underline"
                    >
                      Count it too
                    </button>
                    {' '}if you use a Fabric data agent.
                  </>
                ) : null}
              </p>
            ) : null}
            {!dedicated && current.baselinePeakPct > 0 ? (
              <p className="text-300 leading-400 text-muted-foreground">
                {freeCu >= 0
                  ? `Free today at the busiest hour: ${formatCu(freeCu)} CU of ${current.cus} under the ${ceilingPct}% ceiling.`
                  : `Today the busiest hour is already ${formatCu(-freeCu)} CU over the ${ceilingPct}% ceiling.`}{' '}
                <InfoTip tip={explainFreeToday({ cus: current.cus, ceilingPct, baselinePeakPct: current.baselinePeakPct, sku: current.sku })} label="the free CU" />
              </p>
            ) : null}
            {suggestPilot ? (
              <div>
                <Button size="sm" onClick={onCalibrate}>
                  Measure your own questions
                </Button>
              </div>
            ) : null}
          </div>

          <div className="flex min-w-0 flex-col justify-center gap-200" data-explains="">
            <p className="text-200 leading-200 font-medium text-foreground">
              {current.sku} at the P{percentile} peak{' '}
              <InfoTip tip={explainMeter({ scenario, sku: current.sku, baselinePeakPct: current.baselinePeakPct, planningPeakPct: current.planningPeakPct })} label="the bar" />
            </p>
            <Meter
              segments={meterSegments}
              ceilingPct={ceilingPct}
              description={`On ${current.sku}, existing load peaks at ${current.baselinePeakPct.toFixed(0)} percent and AI raises the planning peak to ${current.planningPeakPct.toFixed(0)} percent.`}
            />
            <ul className="flex flex-wrap gap-x-400 gap-y-100 text-200 leading-200 text-muted-foreground">
              <li className="flex items-center gap-100">
                <span aria-hidden="true" className="size-200 rounded-sm bg-series-baseline" />
                Existing peak {formatPct(current.baselinePeakPct)}
              </li>
              <li className="flex items-center gap-100">
                <span aria-hidden="true" className="size-200 rounded-sm bg-series-dax" />
                AI raises it by {formatInt(peakRise)} pts
              </li>
            </ul>
          </div>
        </div>
        <div className="mt-400 border-t border-border pt-300">
          <DisclaimerNote />
        </div>
      </Card>

      <div className={`grid gap-300 sm:grid-cols-2 ${countsAgent ? 'xl:grid-cols-4' : 'xl:grid-cols-3'}`}>
        <Kpi label="Added average load" value={`+${formatCu(added.averageCu)} CU`} tip={explainAddedAverage({ added, cus: current.cus, sku: current.sku, questionsPlanned, aiMarginPct: plan.aiMarginPct })}>
          {/* The questions the admin planned, as in step 3: the simulated mean varies a little with the random session sizes. */}
          {formatPct((added.averageCu / current.cus) * 100, 1)} of {current.sku} · {formatInt(questionsPlanned)} questions a day
        </Kpi>
        <Kpi label={`Added peak (P${percentile})`} value={`+${formatCu(added.peakCu)} CU`} tip={explainAddedPeak({ scenario, added, cus: current.cus, sku: current.sku })}>
          {formatPct((added.peakCu / current.cus) * 100, 0)} of {current.sku} when the AI alone is busiest
        </Kpi>
        {countsAgent ? (
          <Kpi
            label={tokensShare >= 0.5 ? 'Added load from the data agent' : 'Added load from DAX queries'}
            value={formatPct((tokensShare >= 0.5 ? tokensShare : 1 - tokensShare) * 100)}
            tip={explainAgentShare({ added, splitNote })}
          >
            <span className="flex flex-col gap-100">
              <span
                aria-hidden="true"
                className="flex h-200 overflow-hidden rounded-sm bg-muted"
              >
                <span className="bg-series-dax" style={{ width: `${(1 - tokensShare) * 100}%` }} />
                <span className="bg-series-tokens" style={{ width: `${tokensShare * 100}%` }} />
              </span>
              <span>
                {formatPct((1 - tokensShare) * 100)} DAX (interactive) · {formatPct(tokensShare * 100)} data
                agent (background)
              </span>
              {splitNote ? <span className="text-warning">{splitNote}</span> : null}
            </span>
          </Kpi>
        ) : null}
        <Kpi
          label={`Throttling risk on ${current.sku}`}
          value={formatPct(current.pDelay * 100)}
          tone={VERDICT_TONE[current.verdict] === 'success' ? undefined : VERDICT_TONE[current.verdict]}
          tip={explainThrottlingRisk({ sku: current.sku, pDelay: current.pDelay, runs: plan.runs })}
        >
          of days see delayed interactive requests
        </Kpi>
      </div>
    </div>
  );
}
