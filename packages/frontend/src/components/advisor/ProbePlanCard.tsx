import { LoaderCircle, Square } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { Explain } from '@/components/Explain';
import { Badge, Button, type Tone } from '@/components/ui';
import type { ProbePlanCardData, ProbeRunCardState, ProbeStatus } from '@/hooks/use-advisor';
import type { Complexity } from '@/lib/advisor/contracts';
import { SHAPE_LABEL } from '@/lib/advisor/dax-shape';
import { clockTime, costArrival } from '@/lib/advisor/probe-apply';
import { achievedMix, CLASS_LABEL, mixText } from '@/lib/advisor/probe-settings';
import { explainPatternReach, explainPatternWeight, explainProbeOutcome, explainProbeTotals } from '@/lib/explain/advisor';
import { explainProbeProgress } from '@/lib/explain/cost';
import { plural } from '@/lib/explain/text';
import { explainComplexityClass } from '@/lib/explain/test-queries';
import { formatInt, formatPct } from '@/lib/planner/format';
import { cn } from '@/lib/utils';

import { CoverageSummary } from './CoverageSummary';
import { CARD_CLASS, EYEBROW_CLASS } from './styles';
import { TIER_LABEL } from './trace-labels';

const COMPLEXITY_TONE: Record<Complexity, Tone> = { simple: 'neutral', medium: 'info', complex: 'warning' };

interface HeaderBadge {
  label: string;
  tone: Tone;
  running?: boolean;
}

function headerBadge(card: ProbePlanCardData): HeaderBadge | null {
  switch (card.status) {
    case 'pending':
      return null;
    case 'accepted': {
      const run = card.run;
      if (!run) return { label: 'Approved', tone: 'success' };
      if (!run.summary) return { label: run.stopRequested ? 'Stopping' : 'Running', tone: 'neutral', running: true };
      const { executed, failed, skipped } = run.summary;
      if (executed === 0 && failed > 0) return { label: 'Failed', tone: 'danger' };
      if (run.stopRequested || skipped > 0) return { label: 'Stopped', tone: 'warning' };
      return failed > 0 ? { label: 'Done with errors', tone: 'warning' } : { label: 'Done', tone: 'success' };
    }
    case 'declined':
      return { label: 'Declined', tone: 'neutral' };
    case 'failed':
      return { label: 'Not approved', tone: 'danger' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'neutral' };
  }
}

const NO_RUN_TEXT = {
  accepted: 'Approved.',
  declined: 'Declined. Nothing was run.',
  failed: 'Nothing was run.',
  cancelled: 'Cancelled. Nothing was run.',
} as const;

function RunProgress({ run, onStop }: { run: ProbeRunCardState; onStop: () => void }) {
  const percent = run.total > 0 ? Math.min(100, (run.done / run.total) * 100) : 0;
  return (
    <div className="flex flex-col gap-200">
      <div className="flex items-baseline justify-between gap-200 text-200 leading-200">
        <span className="font-medium text-foreground">Running the queries on your model</span>
        <span className="tabular text-muted-foreground">
          <Explain tip={explainProbeProgress(run.done, run.total)}>
            {formatInt(run.done)} of {formatInt(run.total)}
          </Explain>
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="Probe queries run"
        aria-valuemin={0}
        aria-valuemax={run.total}
        aria-valuenow={run.done}
        aria-valuetext={`${run.done} of ${run.total} queries`}
        className="h-200 overflow-hidden rounded-sm bg-muted"
      >
        <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-200 leading-300 text-muted-foreground [overflow-wrap:anywhere]">
        {run.stopRequested ? 'Stopping after the current query…' : run.label ? `Now: ${run.label}` : 'Starting…'}
      </p>
      <div>
        <Button size="sm" onClick={onStop} disabled={run.stopRequested}>
          <Square aria-hidden="true" className="icon-size-100" />
          Stop
        </Button>
      </div>
    </div>
  );
}

function FollowUp({ probe, onCheck }: { probe: ProbeStatus | null; onCheck: () => void }) {
  if (probe === null) return null;
  if (probe.phase === 'ready') return <p className="text-muted-foreground">Their cost is in the results below.</p>;
  if (probe.phase !== 'waiting') return null;

  const events = probe.via === 'events';
  const arrival = events
    ? probe.reading
      ? 'Reading what each query cost from the capacity events of the accelerator…'
      : 'What they cost is not in the capacity events yet.'
    : costArrival(probe.via, probe.finishedAt);

  return (
    <div className="flex flex-col gap-200">
      <p className="flex items-start gap-100 text-muted-foreground">
        {probe.reading ? <LoaderCircle aria-hidden="true" className="icon-size-100 mt-100 shrink-0 animate-spin" /> : null}
        <span className="min-w-0">{arrival} The plan has not changed.</span>
      </p>
      <div className="flex flex-wrap items-center gap-200">
        {probe.reading ? null : (
          <Button size="sm" onClick={onCheck}>
            {events ? 'Check again' : 'Check the cost now'}
          </Button>
        )}
        {probe.checkedAt && probe.issue ? (
          <span className={cn('min-w-0 [overflow-wrap:anywhere]', probe.issue.pending ? 'text-muted-foreground' : 'text-destructive')}>
            {probe.issue.pending ? `Checked at ${clockTime(probe.checkedAt)}: not there yet.` : probe.issue.text}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function RunSummary({
  run,
  probe,
  onCheck,
}: {
  run: ProbeRunCardState & { summary: NonNullable<ProbeRunCardState['summary']> };
  probe: ProbeStatus | null;
  onCheck: () => void;
}) {
  const { summary } = run;
  const everything = summary.failed === 0 && summary.skipped === 0;
  return (
    <div className="flex flex-col gap-200 text-200 leading-300">
      <p className="font-medium text-foreground">
        {everything
          ? 'All planned queries ran.'
          : run.stopRequested
            ? 'You stopped the run before the end.'
            : summary.executed === 0
              ? 'No query could be run.'
              : 'The run finished with problems.'}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-300 gap-y-100">
        <dt className="text-muted-foreground">Ran</dt>
        <dd className="tabular text-right text-foreground">
          <Explain tip={explainProbeOutcome(summary)}>{formatInt(summary.executed)}</Explain>
        </dd>
        <dt className="text-muted-foreground">Failed</dt>
        <dd className={cn('tabular text-right', summary.failed > 0 ? 'text-destructive' : 'text-foreground')}>
          <Explain tip={explainProbeOutcome(summary)} tabbable={false}>
            {formatInt(summary.failed)}
          </Explain>
        </dd>
        <dt className="text-muted-foreground">Skipped</dt>
        <dd className="tabular text-right text-foreground">
          <Explain tip={explainProbeOutcome(summary)} tabbable={false}>
            {formatInt(summary.skipped)}
          </Explain>
        </dd>
      </dl>
      {summary.errors.length > 0 ? (
        <ul aria-label="Problems" className="flex list-disc flex-col gap-100 pl-500 text-destructive">
          {summary.errors.slice(0, 3).map((error) => (
            <li key={error} className="[overflow-wrap:anywhere]">
              {error}
            </li>
          ))}
        </ul>
      ) : null}
      <FollowUp probe={probe} onCheck={onCheck} />
    </div>
  );
}

/** What a plan of the admin's own questions holds: how many have a query, and how heavy the queries are by their shape. */
function QuestionsSummary({ plan }: { plan: ProbePlanCardData['plan'] }) {
  const asked = plan.questions?.asked ?? plan.patterns.length;
  const unanswered = plan.questions?.unanswered.length ?? 0;
  const planned = achievedMix(plan.patterns);
  return (
    <div aria-label="What this plan covers" className="flex flex-col gap-100 rounded-lg border border-border bg-background/60 p-300 text-200 leading-300">
      <p className="text-foreground">
        <strong className="font-semibold">
          {plan.patterns.length} of your {plural(asked, 'question', 'questions')}
        </strong>{' '}
        {plan.patterns.length === 1 ? 'has' : 'have'} a query, and each runs once.
        {unanswered > 0 ? ` ${plural(unanswered, 'question', 'questions')} the model cannot answer, listed below.` : ''}
      </p>
      {planned ? <p className="text-muted-foreground">By the shape of their DAX: {mixText(planned)}.</p> : null}
    </div>
  );
}

/** Test queries the advisor wants to run on the model. Nothing runs unless the admin approves. */
export function ProbePlanCard({
  card,
  probe = null,
  onDecide,
  onStop,
  onCheck = () => undefined,
}: {
  card: ProbePlanCardData;
  /** Where the latest test queries stand, for the card of that run only. */
  probe?: ProbeStatus | null;
  onDecide: (accept: boolean) => void;
  onStop: () => void;
  onCheck?: () => void;
}) {
  const { plan, run } = card;
  const questions = plan.origin === 'questions';
  const ref = useRef<HTMLElement>(null);
  const pendingOnMount = useRef(card.status === 'pending');
  useEffect(() => {
    if (pendingOnMount.current) ref.current?.focus();
  }, []);

  const badge = headerBadge(card);

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={`Probe plan for ${plan.modelName}`}
      className={cn(CARD_CLASS, card.status === 'pending' ? 'border-primary' : 'border-border')}
    >
      <div className="flex flex-wrap items-center gap-200">
        <span className={EYEBROW_CLASS}>{questions ? 'Your questions' : 'Probe plan'}</span>
        {badge ? (
          <Badge tone={badge.tone}>
            {badge.running ? <LoaderCircle aria-hidden="true" className="icon-size-100 animate-spin" /> : null}
            {badge.label}
          </Badge>
        ) : null}
      </div>
      <h3 className="font-heading text-400 leading-400 font-semibold text-foreground [overflow-wrap:anywhere]">
        {questions ? `Run your questions on ${plan.modelName}` : `Run test queries on ${plan.modelName}`}
      </h3>
      <p className="text-300 leading-400 text-muted-foreground">
        Runs real queries on your model as the app owner; each can consume capacity. Nothing runs unless you
        approve.
      </p>
      <p className="text-200 leading-300 text-muted-foreground">
        {questions
          ? 'The advisor wrote one query for each of your questions from your model’s own tables, columns and measures, following the rules of the Fabric IQ skill for writing DAX. The app checked every name against the model and reads each query’s complexity from its DAX. Open “Show the DAX” on any of them to read it.'
          : 'The advisor wrote these business questions from your model’s own tables, columns and measures, following the rules of the Fabric IQ skill for writing DAX. The app checked every name against the model and reads each query’s complexity from its DAX. Open “Show the DAX” on any of them to read it.'}
      </p>

      {questions ? <QuestionsSummary plan={plan} /> : <CoverageSummary plan={plan} />}

      <ul aria-label={questions ? 'Your questions' : 'Query patterns'} className="flex flex-col gap-200">
        {plan.patterns.map((pattern) => (
          <li key={pattern.id} className="flex flex-col gap-100 rounded-lg border border-border bg-background/60 p-300">
            <div className="flex flex-wrap items-center gap-200">
              {questions ? <span className="tabular text-200 leading-200 text-muted-foreground">{pattern.id}</span> : null}
              {pattern.complexity ? (
                <Badge tone={COMPLEXITY_TONE[pattern.complexity]}>
                  <Explain tip={explainComplexityClass(pattern.complexity, pattern.why ?? [], null)} tabbable={false}>
                    {CLASS_LABEL[pattern.complexity]}
                  </Explain>
                </Badge>
              ) : null}
              {questions ? null : <Badge tone="info">{TIER_LABEL[pattern.tier]}</Badge>}
              {questions ? null : (
                <span className="tabular text-200 leading-200 text-muted-foreground">
                  <Explain tip={explainPatternWeight({ weight: pattern.weight, executions: pattern.executions })}>
                    {formatPct(pattern.weight * 100)} of questions · runs {pattern.executions} {pattern.executions === 1 ? 'time' : 'times'}
                  </Explain>
                </span>
              )}
            </div>
            <p className="text-300 leading-300 [overflow-wrap:anywhere]">{pattern.description}</p>
            {pattern.reach.tables > 0 ? (
              <p className="text-200 leading-200 text-muted-foreground">
                <Explain tip={explainPatternReach(pattern.reach)}>
                  Names {pattern.reach.tables} {pattern.reach.tables === 1 ? 'table' : 'tables'} and {pattern.reach.columns}{' '}
                  {pattern.reach.columns === 1 ? 'column' : 'columns'}.
                </Explain>
                {pattern.shapes && pattern.shapes.length > 0 ? ` ${pattern.shapes.map((s) => SHAPE_LABEL[s]).join(', ')}.` : ''}
              </p>
            ) : null}
            <details className="text-200 leading-300">
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Show the DAX</summary>
              <pre
                tabIndex={0}
                className="mt-100 max-h-48 overflow-auto rounded-md bg-muted p-200 font-monospace whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {pattern.dax}
              </pre>
            </details>
          </li>
        ))}
      </ul>

      {questions && plan.questions && plan.questions.unanswered.length > 0 ? (
        <div className="flex flex-col gap-100 text-200 leading-300">
          <p className="font-medium text-foreground">The model cannot answer</p>
          <ul aria-label="Questions the model cannot answer" className="flex flex-col gap-100 text-muted-foreground">
            {plan.questions.unanswered.map((item) => (
              <li key={item.id} className="[overflow-wrap:anywhere]">
                <span className="tabular mr-100">{item.id}</span>
                {item.text} — {item.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {questions ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-300 gap-y-100 text-200 leading-300">
          <dt className="text-muted-foreground">Queries to run</dt>
          <dd className="tabular text-right text-foreground">{plan.totalExecutions}</dd>
        </dl>
      ) : (
        <dl className="grid grid-cols-[auto_1fr] gap-x-300 gap-y-100 text-200 leading-300">
          <dt className="text-muted-foreground">Runs per pattern, on average</dt>
          <dd className="tabular text-right text-foreground">
            <Explain tip={explainProbeTotals({ repeats: plan.repeats, total: plan.totalExecutions, patterns: plan.patterns.length })}>{plan.repeats}</Explain>
          </dd>
          <dt className="text-muted-foreground">Total executions</dt>
          <dd className="tabular text-right text-foreground">
            <Explain tip={explainProbeTotals({ repeats: plan.repeats, total: plan.totalExecutions, patterns: plan.patterns.length })} tabbable={false}>
              {plan.totalExecutions}
            </Explain>
          </dd>
        </dl>
      )}

      {plan.warnings.length > 0 ? (
        <ul aria-label="Warnings" className="flex flex-col gap-100 text-200 leading-300 text-warning">
          {plan.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}

      {card.status === 'pending' ? (
        <div className="flex flex-wrap items-center gap-200">
          <Button variant="primary" onClick={() => onDecide(true)}>
            Approve
          </Button>
          <Button onClick={() => onDecide(false)}>Decline</Button>
        </div>
      ) : run && !run.summary ? (
        <RunProgress run={run} onStop={onStop} />
      ) : run?.summary ? (
        <RunSummary run={{ ...run, summary: run.summary }} probe={probe} onCheck={onCheck} />
      ) : (
        <p className="text-200 leading-300 text-muted-foreground">{NO_RUN_TEXT[card.status]}</p>
      )}
    </section>
  );
}
