import { Check } from 'lucide-react';
import { useState } from 'react';

import { Explain, InfoTip } from '@/components/Explain';
import { Badge, Button } from '@/components/ui';
import type { ProbeApplyResult } from '@/hooks/use-advisor';
import type { ProbeCostsCard as ProbeCostsData } from '@/lib/advisor/tools';
import { CLASS_LABEL } from '@/lib/advisor/probe-settings';
import { explainProbeTiers } from '@/lib/explain/advisor';
import { explainProbeAverage } from '@/lib/explain/cost';
import { explainQuestionsAverage } from '@/lib/explain/questions';
import { explainClassCosts } from '@/lib/explain/test-queries';
import { formatCu, formatPrecision, formatQueryCu } from '@/lib/planner/format';

import { CARD_CLASS, EYEBROW_CLASS } from './styles';
import { TIER_LABEL } from './trace-labels';

/** Where the cost was read back from, as the card says it. */
const READ_FROM = { events: 'read from the capacity events', 'capacity-metrics': 'read from the Capacity Metrics app' } as const;

/**
 * What the test queries cost on the model, as an average per query: the figure the plan takes. The admin decides
 * to use it; reading it does not change the plan.
 */
export function ProbeCostsCard({
  costs,
  inPlan,
  onUse,
}: {
  costs: ProbeCostsData;
  /** The plan already uses this average. */
  inPlan: boolean;
  /** Puts the average in the plan. */
  onUse: () => ProbeApplyResult;
}) {
  const [outcome, setOutcome] = useState<ProbeApplyResult | null>(null);
  const average = formatQueryCu(costs.averageCuSeconds);
  const questions = costs.plan?.questions !== undefined;
  const queries = questions ? (costs.queries === 1 ? '1 question' : `${costs.queries} questions`) : costs.queries === 1 ? '1 test query' : `${costs.queries} test queries`;
  const tip = questions ? explainQuestionsAverage(costs) : explainProbeAverage(costs);

  return (
    <section aria-label={questions ? 'Measured on your questions' : 'Measured on test queries'} className={`${CARD_CLASS} border-border`}>
      <div className="flex flex-wrap items-center gap-200">
        <span className={EYEBROW_CLASS}>{questions ? 'Your questions’ results' : 'Test query results'}</span>
        {inPlan ? (
          <Badge tone="success">
            <Check aria-hidden="true" className="icon-size-100" />
            In the plan
          </Badge>
        ) : null}
      </div>
      <p className="text-300 leading-400 text-foreground [overflow-wrap:anywhere]">
        A query on {costs.modelName} costs{' '}
        <Explain tip={tip} className="tabular font-semibold whitespace-nowrap">
          {average} CU-s
        </Explain>{' '}
        on average{typeof costs.precisionPct === 'number' ? ` (give or take ${formatPrecision(costs.precisionPct)})` : ''}.
      </p>
      <p className="tabular text-200 leading-300 text-muted-foreground">
        {queries} · median {formatQueryCu(costs.medianCuSeconds)} · 95th percentile {formatQueryCu(costs.p95CuSeconds)} CU-s
        {costs.source ? ` · ${READ_FROM[costs.source]}` : ''}{' '}
        <InfoTip tip={tip} label={questions ? 'the figures of your questions' : 'the test query figures'} />
      </p>

      {inPlan ? (
        <p className="text-200 leading-300 text-muted-foreground">The plan uses this average.</p>
      ) : (
        <>
          <div>
            <Button size="sm" variant="primary" onClick={() => setOutcome(onUse())}>
              Use {average} CU-s per query in the plan
            </Button>
          </div>
          <p className="text-200 leading-300 text-muted-foreground">The plan has not changed yet.</p>
        </>
      )}
      {outcome && !outcome.ok ? (
        <p role="status" className="text-200 leading-300 text-destructive">
          {outcome.message}
        </p>
      ) : null}

      <details className="text-200 leading-300">
        <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Details by complexity and by query type</summary>
        {costs.classes && costs.classes.length > 0 ? (
          <>
            <div className="mt-100 flex items-center gap-100 text-muted-foreground">
              <span>By the complexity the app read from the DAX.</span>
              <InfoTip tip={explainClassCosts(costs.classes)} label="the details by complexity" />
            </div>
            <div data-explains="" className="mt-100 overflow-x-auto" tabIndex={0}>
              <table className="w-full min-w-max border-collapse">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th scope="col" className="border-b border-border py-100 pr-300 font-medium">Class</th>
                    <th scope="col" className="border-b border-border py-100 pr-300 text-right font-medium">Runs</th>
                    <th scope="col" className="border-b border-border py-100 pr-300 text-right font-medium">Mean</th>
                    <th scope="col" className="border-b border-border py-100 text-right font-medium">Range</th>
                  </tr>
                </thead>
                <tbody>
                  {costs.classes.map((row) => (
                    <tr key={row.complexity}>
                      <th scope="row" className="border-b border-border py-100 pr-300 text-left font-normal">{CLASS_LABEL[row.complexity]}</th>
                      <td className="tabular border-b border-border py-100 pr-300 text-right">{row.executions}</td>
                      <td className="tabular border-b border-border py-100 pr-300 text-right">{formatCu(row.meanCuSeconds)} CU-s</td>
                      <td className="tabular border-b border-border py-100 text-right">
                        {formatCu(row.lowCuSeconds)}–{formatCu(row.highCuSeconds)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
        <div className="mt-100 flex items-center gap-100 text-muted-foreground">
          <span>Runs, mean and range per type of query.</span>
          <InfoTip tip={explainProbeTiers()} label="the details by query type" />
        </div>
        <div data-explains="" className="mt-100 overflow-x-auto" tabIndex={0}>
          <table className="w-full min-w-max border-collapse">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th scope="col" className="border-b border-border py-100 pr-300 font-medium">Type</th>
                <th scope="col" className="border-b border-border py-100 pr-300 text-right font-medium">Runs</th>
                <th scope="col" className="border-b border-border py-100 pr-300 text-right font-medium">Mean</th>
                <th scope="col" className="border-b border-border py-100 text-right font-medium">Range</th>
              </tr>
            </thead>
            <tbody>
              {costs.tiers.map((tier) => (
                <tr key={tier.tier}>
                  <th scope="row" className="border-b border-border py-100 pr-300 text-left font-normal">
                    {TIER_LABEL[tier.tier]}
                  </th>
                  <td className="tabular border-b border-border py-100 pr-300 text-right">{tier.executions}</td>
                  <td className="tabular border-b border-border py-100 pr-300 text-right">
                    {formatCu(tier.meanCuSeconds)} CU-s
                  </td>
                  <td className="tabular border-b border-border py-100 text-right">
                    {formatCu(tier.lowCuSeconds)}–{formatCu(tier.highCuSeconds)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {costs.caveats.length > 0 ? (
          <ul className="mt-200 flex list-disc flex-col gap-100 pl-500 text-muted-foreground">
            {costs.caveats.map((caveat) => (
              <li key={caveat}>{caveat}</li>
            ))}
          </ul>
        ) : null}
      </details>
    </section>
  );
}
