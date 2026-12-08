import { Info } from 'lucide-react';

import { InfoTip, Explain } from '@/components/Explain';
import { Badge, Button, Card, type Tone } from '@/components/ui';
import { explainConfidence, explainInteractiveTail, explainRaiseScore, explainSimulatedDays, explainSkuCell, explainSmoothing, explainThrottleStages } from '@/lib/explain/forecast';
import type { Explanation } from '@/lib/explain/types';
import { explainPolicyField } from '@/lib/explain/usage';
import { raiseOptions, scoreConfidence, type Confidence, type FactorState } from '@/lib/flow/confidence';
import { agentProfileOf } from '@/lib/flow/workloads';
import { measuredAgentSentences } from '@/lib/planner/agent-basis';
import { formatPct } from '@/lib/planner/format';
import type { PlanResult } from '@/lib/planner/plan';
import type { Scenario } from '@/lib/planner/types';

import { BaselineNote } from './BaselineNote';

const FACTOR: Record<FactorState, { label: string; tone: Tone }> = {
  good: { label: 'Strong', tone: 'success' },
  fair: { label: 'Fair', tone: 'info' },
  weak: { label: 'Weak', tone: 'warning' },
};

export function AssumptionsCard({
  scenario,
  plan,
  confidence,
  onCalibrate,
  onMethod,
}: {
  scenario: Scenario;
  plan: PlanResult;
  /** What the forecast rests on. Without it the card only warns that no pilot calibrated the cost. */
  confidence?: Confidence;
  onCalibrate: () => void;
  onMethod: () => void;
}) {
  const percentile = Math.round(scenario.policy.percentile * 100);
  const countsAgent = scenario.workloads.some((w) => w.mode === 'data-agent' && w.agentOnThisCapacity);
  const agentSentences = countsAgent ? measuredAgentSentences(agentProfileOf(scenario) ?? undefined) : [];
  // A pilot is only worth suggesting while there is something it would add.
  const suggestPilot = confidence ? confidence.next !== null : plan.confidence !== 'calibrated';
  const focus = plan.metrics.find((m) => m.sku === plan.focusSku) ?? plan.current;
  // The notes the forecast adds are sentences with figures in them: each says where its figure comes from.
  const noteTip = (note: string): Explanation | null =>
    note.startsWith('Existing load alone') ? explainSkuCell('existing', focus, scenario) : note.startsWith('Simulated') ? explainSimulatedDays(plan.runs, scenario.policy.runs) : null;
  const scored = confidence ? scoreConfidence(confidence, plan) : null;
  const raise = confidence ? raiseOptions(confidence, plan) : [];
  return (
    <Card title="How much to trust this" description="What the forecast rests on.">
      <div className="flex flex-col gap-300">
        {confidence ? (
          <div className="flex flex-col gap-200">
            {scored ? (
              <div data-explains="" className="flex flex-col gap-100 rounded-lg border border-border bg-background/60 p-300 text-300 leading-400">
                <p className="text-foreground">
                  <strong className="font-semibold">
                    <Explain tip={explainConfidence(confidence, `Confidence: ${scored.level}`, scored)}>
                      {scored.score} of 100, {scored.level}
                    </Explain>
                  </strong>
                  . The evidence is worth {scored.evidence} of 100
                  {scored.marginScale === null
                    ? '.'
                    : `, taken to ${Math.round(scored.marginFactor * 100)}% of that: ${plan.recommended?.sku ?? 'the recommended capacity'} absorbs ${scored.marginScale >= 64 ? 'more than 64' : scored.marginScale.toFixed(2)} times the estimated AI load before it stops fitting.`}
                </p>
                <p className="text-200 leading-300 text-muted-foreground">A judgement from the evidence, not a statistical guarantee: it says how far to lean on the numbers, not how likely they are to be right.</p>
              </div>
            ) : null}
            <ul data-explains="" aria-label="What the forecast rests on" className="flex flex-col gap-200">
              {confidence.factors.map((factor) => (
                <li key={factor.key} className="flex items-start gap-200 text-300 leading-400 text-foreground">
                  <span className="mt-100 shrink-0">
                    <Badge tone={FACTOR[factor.state].tone}>
                      {FACTOR[factor.state].label} {factor.score}
                    </Badge>
                  </span>
                  <span className="min-w-0">
                    <strong className="font-semibold">{factor.label}.</strong> {factor.text}
                  </span>
                </li>
              ))}
            </ul>
            {raise.length > 0 ? (
              <div data-explains="" className="rounded-lg bg-accent px-300 py-200 text-300 leading-400 text-accent-foreground">
                <p className="flex items-center gap-100">
                  <strong className="font-semibold">To raise it:</strong>
                  <InfoTip tip={explainRaiseScore()} label="the steps that raise the score" />
                </p>
                <ul aria-label="To raise the score" className="mt-100 flex list-disc flex-col gap-100 pl-500">
                  {raise.map((option) => (
                    <li key={option.text}>
                      {option.text} <span className="tabular whitespace-nowrap">(about +{option.gain} points)</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : confidence.next ? (
              <p className="rounded-lg bg-accent px-300 py-200 text-300 leading-400 text-accent-foreground">
                <strong className="font-semibold">To raise it:</strong> {confidence.next}
              </p>
            ) : null}
          </div>
        ) : plan.confidence !== 'calibrated' ? (
          <div className="flex gap-300 rounded-lg bg-warning/10 p-300 text-300 leading-400 text-foreground">
            <Info aria-hidden="true" className="icon-size-300 mt-100 shrink-0 text-warning" />
            <p>
              The cost of a question is <strong>not measured on your own questions</strong>: it is a
              number you typed or a measurement of the model, not of what your users will ask. The CU of a
              DAX query depends on your model and cannot be derived from CPU time, so measure your own
              questions (Calibrate tab) before committing to a capacity.
            </p>
          </div>
        ) : null}

        <ul className="flex list-disc flex-col gap-200 pl-500 text-300 leading-400 text-foreground">
          <li>
            {plan.aiMarginPct > 0
              ? `Every CU-second of the AI carries a ${formatPct(plan.aiMarginPct)} margin: it makes the capacity safer against a cost that is under-estimated, and it does not make the estimate more accurate.`
              : 'No margin is added to the AI’s CU-seconds: a cost that is under-estimated makes the capacity too small by as much.'}{' '}
            <InfoTip tip={explainPolicyField('aiMarginPct', plan.aiMarginPct)} label="the margin on the AI’s CU-seconds" />
          </li>
          <li>
            {countsAgent
              ? 'The data agent is billed per token as a background operation, so Fabric spreads its cost over 24 hours. The rates are on the Method tab.'
              : 'The data agent’s own token cost is not counted. A Fabric data agent bills its tokens to the capacity as well, usually far more than the DAX it writes: count it in step 4 if you use one.'}
            {agentSentences.length > 0 ? ` ${agentSentences.join(' ')}` : ''}
            {countsAgent ? (
              <>
                {' '}
                <InfoTip tip={explainSmoothing()} label="the 24-hour smoothing" />
              </>
            ) : null}
          </li>
          <li>
            DAX execution is an interactive operation smoothed over at least 5 minutes, so peaks
            come from bursts of questions and heavy queries, not from the daily average.{' '}
            <InfoTip tip={explainSmoothing()} label="the 5-minute smoothing" />{' '}
            <InfoTip tip={explainInteractiveTail()} label="the interactive tail" />
          </li>
          <li>
            Fabric starts to delay interactive requests when the capacity of the next 10 minutes
            is used up, by the carry-forward and by what smoothing has already scheduled. The days
            throttled figure counts simulated days with at least one such moment.{' '}
            <InfoTip tip={explainThrottleStages()} label="the throttling rule" />
          </li>
          <li>
            {plan.runs} days were simulated and the P{percentile} day is used for sizing.{' '}
            <InfoTip tip={explainSimulatedDays(plan.runs, scenario.policy.runs)} label="the simulated days" />
          </li>
          {scenario.baseline.spikes ? (
            <li>
              <BaselineNote spikes={scenario.baseline.spikes} sku={scenario.baseline.currentSku} />
            </li>
          ) : null}
          {plan.notes.map((note) => {
            const tip = noteTip(note);
            return (
              <li key={note}>
                {note}
                {tip ? (
                  <>
                    {' '}
                    <InfoTip tip={tip} />
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>

        <div className="flex flex-wrap gap-200">
          {suggestPilot ? (
            <Button size="sm" variant="primary" onClick={onCalibrate}>
              Measure your own questions
            </Button>
          ) : null}
          <Button size="sm" onClick={onMethod}>
            Read the method
          </Button>
        </div>
      </div>
    </Card>
  );
}
