import { DISCLAIMER_TEXT } from '@/lib/disclaimer';
import { scoreConfidence, type Confidence } from '@/lib/flow/confidence';
import { measuredProfileOf } from '@/lib/flow/workloads';

import { measuredAgentSentences } from './agent-basis';
import { describeBaselineSpikes } from './baseline-note';
import { describeBorderline, forecastErrorPts } from './borderline';
import { PEAK_NOISE_PCT_AT_100_DAYS, peakNoisePts, percentileNoiseFactor } from './constants';
import { formatCu, formatInt, formatPct } from './format';
import type { PlanResult } from './plan';
import { dailyQuestions } from './scenario';
import type { Scenario, SkuMetrics } from './types';

const VERDICT_LABEL: Record<SkuMetrics['verdict'], string> = {
  ok: 'Within policy',
  tight: 'Tight',
  insufficient: 'Throttling likely',
};

const CONFIDENCE_LABEL = {
  starter: 'Not calibrated with pilot measurements',
  mixed: 'Partly calibrated',
  calibrated: 'Calibrated with pilot measurements',
} as const;

/** What the forecast says of its own error: for the recommended size, or for an AI peak of half the capacity when no capacity fits. */
function precision(plan: PlanResult, aiPeakCu: number, percentile: number): string {
  const wider = percentileNoiseFactor(percentile);
  const sized = Math.abs(wider - 1) < 0.05 ? '' : `; at P${Math.round(percentile * 100)} the error is ${wider.toFixed(1)} times the one at P95`;
  const how = `one standard deviation: ${PEAK_NOISE_PCT_AT_100_DAYS}% of the AI’s own peak at 100 days and P95, falling with the square root of the days${sized}`;
  const after = 'two forecasts of the same plan differ by about 1.4 times that. The existing load adds none of it: it is the same on every simulated day.';
  const { recommended } = plan;
  if (!recommended) {
    return `the planning peak is known to about ±${peakNoisePts(plan.runs, undefined, percentile).toFixed(1)} points for an AI peak of half the capacity (${how}): ${after}`;
  }
  const points = forecastErrorPts(plan.runs, aiPeakCu, recommended.cus, percentile);
  return `the planning peak of ${recommended.sku} is known to about ±${points.toFixed(1)} points (${how}; the AI peaks at ${formatPct((aiPeakCu / recommended.cus) * 100)} of ${recommended.sku}): ${after}`;
}

/** Markdown an admin can paste into a ticket or an email. */
export function buildSummary(scenario: Scenario, plan: PlanResult, confidence?: Confidence): string {
  const { added, current, recommended } = plan;
  const ceiling = scenario.policy.ceilingPct;
  const percentile = Math.round(scenario.policy.percentile * 100);
  const lines: string[] = [];

  lines.push('# Fabric AI capacity plan', '', `> ${DISCLAIMER_TEXT}`, '');
  if (recommended) {
    lines.push(
      recommended.sku === current.sku
        ? `**Result:** ${current.sku} keeps the planned AI workload within the ${ceiling}% ceiling.`
        : `**Result:** move from ${current.sku} to ${recommended.sku} to keep the planned AI workload within the ${ceiling}% ceiling.`
    );
  } else {
    lines.push(
      `**Result:** no single capacity up to F2048 meets the ${ceiling}% ceiling. Split the workload across capacities or reduce its scope.`
    );
  }
  if (plan.borderline) lines.push(`**Borderline:** ${describeBorderline(plan.borderline, scenario.policy.percentile)}`);
  if (scenario.baseline.spikes) lines.push(`**Existing load:** ${describeBaselineSpikes(scenario.baseline.spikes)}`);
  if (confidence) {
    const scored = scoreConfidence(confidence, plan);
    lines.push(
      `**Confidence:** ${scored.score}/100 (${scored.level}). The evidence is worth ${scored.evidence}/100${
        scored.marginScale === null ? '' : `, and ${recommended?.sku ?? 'the recommended capacity'} absorbs ${scored.marginScale >= 64 ? 'more than 64' : scored.marginScale.toFixed(2)} times the estimated AI load before it stops fitting`
      }. A judgement from the evidence, not a statistical guarantee.`,
      ...confidence.factors.filter((f) => f.key !== 'usage').map((f) => `- ${f.label}: ${f.state} (${f.score}/100). ${f.text}`),
      ''
    );
  } else {
    lines.push(`**Confidence:** ${CONFIDENCE_LABEL[plan.confidence]}.`, '');
  }

  const countsAgent = scenario.workloads.some((w) => w.mode === 'data-agent' && w.agentOnThisCapacity);
  const agentSentences = countsAgent ? measuredAgentSentences(measuredProfileOf(scenario)) : [];
  const onDemand = added.onDemandCuSecondsPerDay;
  lines.push(
    '## What the AI workload adds',
    `- Questions per day: ${formatInt(added.dailyQuestions)} (${formatInt(dailyQuestions(scenario))} planned)`,
    plan.aiMarginPct > 0
      ? `- Margin: ${formatPct(plan.aiMarginPct)} added to the AI's CU-seconds (DAX and data agent), included in the figures below. It makes the sizing safer, not the estimate more accurate.`
      : "- Margin: none added to the AI's CU-seconds.",
    countsAgent
      ? onDemand !== undefined
        ? `- Average load on this capacity: ${formatCu(added.averageCu)} CU from DAX queries (interactive). The data agent is billed on demand: its ${formatInt(onDemand)} CU-seconds a day are not on this capacity (on-demand billing is a preview) and are not in the load or the peaks below.`
        : `- Average load: ${formatCu(added.averageCu)} CU, of which the data agent ${formatCu(added.backgroundAverageCu)} CU (background, smoothed over 24 h) and DAX queries ${formatCu(added.interactiveAverageCu)} CU (interactive)`
      : `- Average load: ${formatCu(added.averageCu)} CU from DAX queries (interactive). The data agent's own token cost is not counted.`,
    ...agentSentences.map((sentence) => `- ${sentence}`),
    `- P${percentile} peak of the AI load alone: ${formatCu(added.peakCu)} CU`,
    ''
  );

  lines.push(
    `## Capacity check (P${percentile} daily peak, ceiling ${ceiling}%)`,
    '| Capacity | Existing load peak | Peak with AI | Days with throttling | Verdict |',
    '| --- | --- | --- | --- | --- |'
  );
  for (const m of plan.metrics) {
    if (m.cus < current.cus / 2 && m.verdict === 'insufficient') continue;
    lines.push(
      `| ${m.sku} | ${formatPct(m.baselinePeakPct)} | ${formatPct(m.planningPeakPct)} | ${formatPct(m.pDelay * 100)} | ${VERDICT_LABEL[m.verdict]} |`
    );
  }
  lines.push('');

  const headroom =
    plan.headroomScale >= 64
      ? 'more than 64 times the planned adoption'
      : plan.headroomScale === 0
        ? 'no additional AI users (existing load already exceeds the ceiling)'
        : `about ${formatInt(plan.headroomUsers)} daily active users (${plan.headroomScale.toFixed(2)} x the plan)`;
  lines.push(`${plan.focusSku} absorbs ${headroom} within policy.`, '');

  lines.push(
    '## Method',
    countsAgent
      ? '- Monte Carlo of AI sessions over a 24 h day on 30-second timepoints. DAX is smoothed over 5 minutes (interactive), the data agent over 24 hours (background).'
      : '- Monte Carlo of AI sessions over a 24 h day on 30-second timepoints. DAX is smoothed over 5 minutes (interactive).',
    ...(countsAgent ? ['- Token rates: 100 / 10 / 400 CU seconds per 1,000 input / cached input / output tokens.'] : []),
    '- Throttling: interactive requests are delayed when the capacity of the next 10 minutes is used up (the carry-forward plus what smoothing has already scheduled) and rejected when the next 60 minutes are. An estimate.',
    `- Precision: ${formatInt(plan.runs)} random days were simulated, so ${precision(plan, added.peakCu, scenario.policy.percentile)}`,
    plan.confidence === 'calibrated'
      ? '- Cost per question comes from measured pilot runs.'
      : '- Cost per query is an average measured on the semantic model when its history had enough queries, and an assumption otherwise. Measure your own questions (Calibrate tab) or run a pilot before committing to a SKU.'
  );
  return lines.join('\n');
}
