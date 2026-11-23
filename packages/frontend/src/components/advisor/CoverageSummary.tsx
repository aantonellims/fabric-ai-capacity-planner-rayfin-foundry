import { Explain } from '@/components/Explain';
import { SHAPE_LABEL, CALC_LABEL } from '@/lib/advisor/dax-shape';
import { achievedMix, mixText } from '@/lib/advisor/probe-settings';
import type { ProbePlanView } from '@/lib/advisor/services';
import { explainProbeTotals } from '@/lib/explain/advisor';
import { explainComplexityMix, explainCoverage } from '@/lib/explain/test-queries';

/**
 * What the plan was built to, and how it spreads over the model: the number of test queries and their complexity as
 * asked and as planned, and the facts, dimensions, measures, kinds of question and calculations the queries reach.
 */
export function CoverageSummary({ plan }: { plan: ProbePlanView }) {
  const coverage = plan.coverage;
  const asked = plan.asked ?? null;
  const planned = achievedMix(plan.patterns);
  const rows: { label: string; value: string }[] = coverage?.checked
    ? [
        { label: 'Fact tables', value: `${coverage.facts.touched.length} of ${coverage.facts.main.length} main` },
        { label: 'Dimensions', value: `${coverage.dimensions.used.length} of ${coverage.dimensions.total}` },
        { label: 'Measures', value: `${coverage.measures.used.length} of ${coverage.measures.total}` },
        { label: 'Kinds of question', value: coverage.shapes.covered.map((s) => SHAPE_LABEL[s].toLowerCase()).join(', ') || 'none' },
        { label: 'Calculations', value: coverage.calcs.covered.map((c) => CALC_LABEL[c].toLowerCase()).join(', ') || 'none' },
      ]
    : [];

  return (
    <div aria-label="What this plan covers" className="flex flex-col gap-200 rounded-lg border border-border bg-background/60 p-300 text-200 leading-300">
      <p data-explains="" className="text-foreground">
        <Explain tip={explainProbeTotals({ repeats: plan.repeats, total: plan.totalExecutions, patterns: plan.patterns.length })}>
          <strong className="font-semibold">{plan.totalExecutions} test queries</strong> from {plan.patterns.length} distinct questions.
        </Explain>
        {asked?.mix ? (
          <>
            {' '}
            <Explain tip={explainComplexityMix(asked.mix)}>
              Asked: {mixText(asked.mix)}.{planned ? ` Planned: ${mixText(planned)}.` : ''}
            </Explain>
          </>
        ) : null}
      </p>
      {coverage ? (
        <div data-explains="" className="flex flex-col gap-100">
          <p className="text-muted-foreground">
            <Explain tip={explainCoverage(coverage)}>{coverage.checked ? 'Spread over the model' : 'Not checked against the model'}</Explain>
          </p>
          {rows.length > 0 ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-300 gap-y-100">
              {rows.map((row) => (
                <div key={row.label} className="contents">
                  <dt className="text-muted-foreground">{row.label}</dt>
                  <dd className="text-right text-foreground [overflow-wrap:anywhere]">{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {coverage.gaps.length > 0 ? (
            <ul aria-label="Not covered" className="flex list-disc flex-col gap-100 pl-500 text-warning">
              {coverage.gaps.map((gap) => (
                <li key={gap}>{gap}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
