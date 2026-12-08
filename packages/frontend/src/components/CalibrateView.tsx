import { LoaderCircle } from 'lucide-react';
import { useId, useMemo, useState, type ReactNode } from 'react';

import { Explain, InfoTip } from '@/components/Explain';
import { Badge, Button, Card, SelectField, type Tone } from '@/components/ui';
import type { AdvisorApi, ProbeApplyResult, ProbeStatus } from '@/hooks/use-advisor';
import { MAX_PATTERNS, MAX_QUESTION_CHARS, type Complexity, type MeasuredQuestion, type ProbeCostSource } from '@/lib/advisor/contracts';
import { clockTime, costArrival } from '@/lib/advisor/probe-apply';
import { CLASS_LABEL } from '@/lib/advisor/probe-settings';
import { questionRows, type QuestionRow } from '@/lib/advisor/question-rows';
import { parseQuestions, type CalibrateDraft } from '@/lib/advisor/questions';
import { explainEventsDelay, explainMetricsDelay, explainProbeProgress } from '@/lib/explain/cost';
import { explainQuestionCost, explainQuestionLimits, explainQuestionsAverage, explainQuestionsLeftOut, explainQuestionsLimits } from '@/lib/explain/questions';
import { cuText, plural } from '@/lib/explain/text';
import type { Explanation } from '@/lib/explain/types';
import { formatInt, formatPrecision } from '@/lib/planner/format';

/** What the tab needs of the advisor: whether it is busy, the latest run and what to do with its cost. */
export type CalibrateAdvisor = Pick<AdvisorApi, 'probe' | 'busy' | 'pending' | 'checkProbeCosts' | 'applyProbeCosts' | 'holdsProbeCosts'>;

export interface CalibrateModel {
  id: string;
  name: string;
}

const COMPLEXITY_TONE: Record<Complexity, Tone> = { simple: 'neutral', medium: 'info', complex: 'warning' };

const PLACEHOLDER = `How many orders did we take last month?
Which five products brought in the most revenue this year?
How does revenue this quarter compare with the same quarter last year?`;

const NOT_AVAILABLE =
  'Reading what a query cost is not offered with FUAM alone: it keeps a total per day, from which the cost of a few queries cannot be read back. Connect the app to the Capacity Events accelerator, which holds the cost of each query seconds after it ran (the README explains how), or choose the Capacity Metrics app as the source on the Plan tab, which Microsoft does not support for this use.';

type Stage = 'idle' | 'writing' | 'approval' | 'running' | 'not-run' | 'reading' | 'ready' | 'stalled';

function stageOf(status: ProbeStatus | null, waitingForPlan: boolean, advisor: CalibrateAdvisor): Stage {
  if (status) {
    switch (status.phase) {
      case 'running':
        return 'running';
      case 'not-run':
        return 'not-run';
      case 'waiting':
        return 'reading';
      case 'ready':
        return 'ready';
    }
  }
  if (!waitingForPlan) return 'idle';
  if (advisor.pending?.kind === 'probe-plan') return 'approval';
  return advisor.busy ? 'writing' : 'stalled';
}

function StatusLine({ tone, badge, spinning, children, tip }: { tone: Tone; badge: string; spinning?: boolean; children: ReactNode; tip?: Explanation }) {
  return (
    <div role="status" className="flex flex-col gap-200">
      <div>
        <Badge tone={tone}>
          {spinning ? <LoaderCircle aria-hidden="true" className="icon-size-100 animate-spin" /> : null}
          {badge}
        </Badge>
      </div>
      <div data-explains="" className="flex items-start gap-100">
        <p className="min-w-0 flex-1 text-300 leading-400 text-muted-foreground [overflow-wrap:anywhere]">{children}</p>
        {tip ? <InfoTip tip={tip} /> : null}
      </div>
    </div>
  );
}

function RowResult({ row, source }: { row: QuestionRow; source: ProbeCostSource | undefined }) {
  switch (row.state) {
    case 'measured':
      return (
        <span className="tabular font-medium text-foreground">
          <Explain tip={explainQuestionCost({ id: row.id, cuSeconds: row.cuSeconds ?? 0, source })}>{cuText(row.cuSeconds ?? 0)}</Explain>
        </span>
      );
    case 'reading':
      return <span className="text-muted-foreground">Reading the cost…</span>;
    case 'waiting':
      return <span className="text-muted-foreground">Not run yet</span>;
    case 'skipped':
      return <span className="text-muted-foreground">Not run</span>;
    case 'failed':
      return <span className="text-destructive">The query failed</span>;
    case 'no-cost':
      return <span className="text-muted-foreground">No cost recorded</span>;
    case 'unanswered':
      return <span className="text-muted-foreground">Not answerable</span>;
  }
}

function QuestionList({ rows, source }: { rows: QuestionRow[]; source: ProbeCostSource | undefined }) {
  return (
    <ul aria-label="Your questions and what each one cost" className="flex flex-col gap-200">
      {rows.map((row) => (
        <li key={row.id} className="flex flex-col gap-100 rounded-lg border border-border bg-background/60 p-300">
          <div className="flex items-start justify-between gap-300">
            <p className="min-w-0 text-300 leading-300 [overflow-wrap:anywhere]">
              <span className="tabular mr-200 text-200 text-muted-foreground">{row.id}</span>
              {row.text}
            </p>
            <div className="shrink-0 text-right text-200 leading-300">
              <RowResult row={row} source={source} />
            </div>
          </div>
          {row.complexity ? (
            <div>
              <Badge tone={COMPLEXITY_TONE[row.complexity]}>{CLASS_LABEL[row.complexity]}</Badge>
            </div>
          ) : null}
          {row.reason ? <p className="text-200 leading-300 text-muted-foreground [overflow-wrap:anywhere]">The advisor says: {row.reason}</p> : null}
          {row.state === 'no-cost' ? (
            <p className="text-200 leading-300 text-muted-foreground">
              The capacity recorded no operation for this query: it was too light to be recorded, or it could not be matched. It is left out of the average.
            </p>
          ) : null}
          {row.dax ? (
            <details className="text-200 leading-300">
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Show the DAX</summary>
              <pre tabIndex={0} className="mt-100 max-h-48 overflow-auto rounded-md bg-muted p-200 font-monospace whitespace-pre-wrap [overflow-wrap:anywhere]">
                {row.dax}
              </pre>
            </details>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** The figure the plan takes, with a button to put it there when the plan does not hold it yet. */
function Outcome({ status, advisor, onGoToPlan }: { status: ProbeStatus & { costs: NonNullable<ProbeStatus['costs']> }; advisor: CalibrateAdvisor; onGoToPlan: () => void }) {
  const [applied, setApplied] = useState<ProbeApplyResult | null>(null);
  const { costs } = status;
  const inPlan = advisor.holdsProbeCosts(costs);
  const average = cuText(costs.averageCuSeconds);
  const asked = costs.plan?.questions?.asked ?? costs.queries;
  const without = Math.max(0, asked - costs.queries);

  return (
    <div className="flex flex-col gap-300 rounded-lg border border-border bg-background p-300">
      <div className="flex flex-col gap-100">
        <span className="text-200 leading-200 text-muted-foreground">Cost of a query on {status.modelName}</span>
        <p className="tabular font-heading text-500 leading-500 font-semibold">
          <Explain tip={explainQuestionsAverage(costs)}>{average}</Explain>
        </p>
        <p data-explains="" className="tabular text-200 leading-300 text-muted-foreground">
          {plural(costs.queries, 'question', 'questions')} measured
          {typeof costs.precisionPct === 'number' ? `, give or take ${formatPrecision(costs.precisionPct)}` : ''} · median {cuText(costs.medianCuSeconds)} · 95th percentile {cuText(costs.p95CuSeconds)} · read from{' '}
          {costs.source === 'events' ? 'the capacity events' : 'the Capacity Metrics app'} <InfoTip tip={explainQuestionsAverage(costs)} />
        </p>
        {without > 0 ? (
          <p data-explains="" className="text-200 leading-300 text-muted-foreground">
            {without === 1 ? '1 of your questions has' : `${formatInt(without)} of your questions have`} no cost and {without === 1 ? 'is' : 'are'} left out of the average: the model could not answer {without === 1 ? 'it' : 'them'}, the query failed, or the capacity recorded nothing for {without === 1 ? 'it' : 'them'}.{' '}
            <InfoTip tip={explainQuestionsLeftOut({ asked, measured: costs.queries })} />
          </p>
        ) : null}
      </div>
      {inPlan ? (
        <div className="flex flex-wrap items-center gap-200">
          <Badge tone="success">In your plan</Badge>
          <span className="min-w-0 text-200 leading-300 text-muted-foreground">
            The plan uses <Explain tip={explainQuestionsAverage(costs)}>{average}</Explain> as the cost of a query on {status.modelName}.
          </span>
          <Button size="sm" onClick={onGoToPlan}>
            See the forecast
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-200">
          <div>
            <Button variant="primary" onClick={() => setApplied(advisor.applyProbeCosts(costs))}>
              Use {average} as the cost of a query
            </Button>
          </div>
          {applied && !applied.ok ? (
            <p role="alert" className="text-200 leading-300 text-destructive">
              {applied.message}
            </p>
          ) : null}
        </div>
      )}
      <p className="text-200 leading-300 text-muted-foreground">
        “Queries per question” in step 4 stays as it is: the advisor wrote one query for each question, and your data agent may send several.
      </p>
    </div>
  );
}

function ReadingStatus({ status, advisor }: { status: ProbeStatus; advisor: CalibrateAdvisor }) {
  const events = status.via === 'events';
  const clock = status.finishedAt ? clockTime(status.finishedAt) : '';
  const arrival = events
    ? status.reading
      ? 'Reading what each one cost from the capacity events of the accelerator…'
      : 'What they cost is not in the capacity events yet.'
    : costArrival(status.via, status.finishedAt);
  return (
    <div className="flex flex-col gap-200">
      <StatusLine tone="neutral" badge={status.reading ? 'Reading' : 'Waiting'} spinning={status.reading} tip={events ? explainEventsDelay() : explainMetricsDelay()}>
        {plural(status.ran, 'query', 'queries')} ran on {status.modelName}
        {clock ? ` at ${clock}` : ''}. {arrival}
        {status.checkedAt && status.issue ? ` ${status.issue.pending ? `Checked at ${clockTime(status.checkedAt)}: not there yet.` : status.issue.text}` : ''}
      </StatusLine>
      {status.reading ? null : (
        <div>
          <Button size="sm" onClick={() => void advisor.checkProbeCosts()}>
            {events ? 'Check again' : 'Check the cost now'}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * The Calibrate tab. The admin types the questions their users will ask; the advisor writes the DAX each one would
 * run, the admin approves it, the app runs the queries and reads what each cost, and the average goes into the plan
 * as the cost of a query.
 */
export function CalibrateView({
  squeezed = false,
  models,
  available,
  advisor,
  draft,
  onDraftChange,
  onMeasure,
  onOpenAdvisor,
  onGoToPlan,
}: {
  /** The advisor is open beside the page, so the room is less than the screen's: two columns need more of it. */
  squeezed?: boolean;
  /** The models the plan is for (step 1 of the Plan tab). */
  models: CalibrateModel[];
  /** What a query cost can be read back: not with FUAM alone, which keeps a total per day. */
  available: boolean;
  advisor: CalibrateAdvisor;
  draft: CalibrateDraft;
  onDraftChange: (draft: CalibrateDraft) => void;
  onMeasure: (model: CalibrateModel, questions: MeasuredQuestion[]) => void;
  onOpenAdvisor: () => void;
  onGoToPlan: () => void;
}) {
  const textId = useId();
  const { text, modelId, request } = draft;

  const parsed = useMemo(() => parseQuestions(text), [text]);
  const model = models.find((m) => m.id === modelId) ?? models[0] ?? null;
  const busy = advisor.busy || advisor.pending !== null;
  const canMeasure = available && model !== null && parsed.questions.length > 0 && !busy;

  const latest = advisor.probe?.origin === 'questions' ? advisor.probe : null;
  const status = latest !== null && latest.plan.id !== request?.previousPlanId ? latest : null;
  const stage = stageOf(status, request !== null && status === null, advisor);
  const rows = questionRows(status);

  const measure = () => {
    if (!model || !canMeasure) return;
    onDraftChange({ ...draft, request: { previousPlanId: advisor.probe?.plan.id ?? null } });
    onMeasure(model, parsed.questions);
  };

  return (
    <div className={`grid items-start gap-400 ${squeezed ? 'min-[1720px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]' : 'xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]'}`}>
      <div className="flex flex-col gap-400">
        <Card
          title="Measure your own questions"
          description="Type the questions your users will ask. The advisor writes the DAX each one would run, you approve it, the app runs it on your model and reads what it cost. The average goes into your plan as the cost of a query."
        >
          <div className="flex flex-col gap-300">
            {models.length === 0 ? (
              <div role="note" className="flex flex-col gap-200 rounded-lg bg-accent px-300 py-200 text-200 leading-300 text-accent-foreground">
                <p>Choose the semantic model your users will ask about in step 1 of the Plan tab first: the questions run on it.</p>
                <div>
                  <Button size="sm" onClick={onGoToPlan}>
                    Go to the plan
                  </Button>
                </div>
              </div>
            ) : null}
            {models.length > 1 ? (
              <SelectField label="Model to ask them on" value={model?.id ?? ''} onChange={(next) => onDraftChange({ ...draft, modelId: next })} options={models.map((m) => ({ value: m.id, label: m.name }))} disabled={busy} />
            ) : null}
            {models.length === 1 ? (
              <p className="text-300 leading-400 text-muted-foreground">
                Model: <span className="font-medium text-foreground [overflow-wrap:anywhere]">{models[0].name}</span>
              </p>
            ) : null}

            <div className="flex flex-col gap-100">
              <label htmlFor={textId} className="text-200 leading-200 font-medium text-foreground">
                Your questions, one per line
              </label>
              <textarea
                id={textId}
                value={text}
                onChange={(event) => onDraftChange({ ...draft, text: event.target.value })}
                rows={10}
                spellCheck
                placeholder={PLACEHOLDER}
                aria-describedby={`${textId}-help`}
                className="w-full rounded-lg border border-input bg-card p-300 text-300 leading-400 text-foreground placeholder:text-muted-foreground"
              />
              <p id={`${textId}-help`} data-explains="" className="text-200 leading-300 text-muted-foreground">
                {plural(parsed.questions.length, 'question', 'questions')} of at most {MAX_PATTERNS}, each up to {MAX_QUESTION_CHARS} characters. Write them the way your users would, with real names and periods: the advisor looks the values up in the model.{' '}
                <InfoTip tip={explainQuestionLimits(MAX_PATTERNS, MAX_QUESTION_CHARS)} />
              </p>
              {parsed.notes.map((note) => (
                <p key={note} role="status" className="text-200 leading-300 text-warning">
                  {note}
                </p>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-200">
              <Button variant="primary" disabled={!canMeasure} onClick={measure}>
                Measure {parsed.questions.length === 1 ? 'this question' : 'these questions'}
              </Button>
              {busy ? <span className="text-200 leading-300 text-muted-foreground">The advisor is busy with another request.</span> : null}
            </div>
            {!available ? <p className="text-200 leading-300 text-muted-foreground">{NOT_AVAILABLE}</p> : null}
          </div>
        </Card>

        <Card title="What this measures">
          <div className="flex flex-col gap-200 text-300 leading-400 text-muted-foreground">
            <p>
              The queries are the ones the advisor writes for your questions, the way a Fabric data agent would: they are not your data agent’s own. The app runs each once, as the app owner, and the capacity records what it cost.{' '}
              <InfoTip tip={explainQuestionsLimits()} />
            </p>
            <p>
              Row-level security, cache sharing, many users at once and the data agent’s own cost in tokens (step 4) are not in the figure. It is a measured starting point, not a replacement for watching the first real users.
            </p>
          </div>
        </Card>
      </div>

      <Card title="What it costs" description={status ? status.modelName : 'The result appears here, question by question.'}>
        <div className="flex flex-col gap-400">
          {stage === 'idle' ? (
            <ol className="flex list-decimal flex-col gap-100 pl-500 text-300 leading-400 text-muted-foreground">
              <li>The advisor writes a query for each of your questions, from your model’s own tables, columns and measures.</li>
              <li>It shows them to you. Nothing runs until you approve.</li>
              <li>The app runs them one at a time and reads what each one cost from the capacity.</li>
              <li>The average becomes the cost of a query in your plan.</li>
            </ol>
          ) : null}

          {stage === 'writing' ? (
            <StatusLine tone="neutral" badge="Writing" spinning>
              The advisor is reading your model and writing a query for each question. This takes a minute or two.
            </StatusLine>
          ) : null}

          {stage === 'approval' ? (
            <div className="flex flex-col gap-200">
              <StatusLine tone="warning" badge="Waiting for you">
                The advisor wrote the queries and shows them in its panel, with the DAX of each. Nothing runs until you approve them.
              </StatusLine>
              <div>
                <Button size="sm" variant="primary" onClick={onOpenAdvisor}>
                  Open the advisor
                </Button>
              </div>
            </div>
          ) : null}

          {stage === 'stalled' ? (
            <div className="flex flex-col gap-200">
              <StatusLine tone="neutral" badge="Nothing to run">
                The advisor finished without a plan to run: you declined it, or it could not write queries it could stand behind. Its messages say why. Change the questions or ask again.
              </StatusLine>
              <div>
                <Button size="sm" onClick={onOpenAdvisor}>
                  Open the advisor
                </Button>
              </div>
            </div>
          ) : null}

          {status && stage === 'running' ? (
            <StatusLine tone="neutral" badge="Running" spinning tip={explainProbeProgress(status.ran, status.planned)}>
              {formatInt(status.ran)} of {formatInt(status.planned)} queries have run on {status.modelName}.
            </StatusLine>
          ) : null}

          {status && stage === 'not-run' ? (
            <StatusLine tone="danger" badge="Failed">
              No query could run on {status.modelName}. {status.issue?.text ?? ''}
            </StatusLine>
          ) : null}

          {status && stage === 'reading' ? <ReadingStatus status={status} advisor={advisor} /> : null}

          {status && stage === 'ready' && status.costs ? <Outcome status={{ ...status, costs: status.costs }} advisor={advisor} onGoToPlan={onGoToPlan} /> : null}

          {status?.plan.warnings.length ? (
            <ul aria-label="Warnings" className="flex flex-col gap-100 text-200 leading-300 text-warning">
              {status.plan.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}

          {rows.length > 0 ? <QuestionList rows={rows} source={status?.costs?.source} /> : null}
        </div>
      </Card>
    </div>
  );
}
