import { LoaderCircle } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { Explain, InfoTip } from '@/components/Explain';
import { AgentMeasurement, type MeasurementApi } from '@/components/flow/AgentMeasurement';
import { FailureNotice, RetryButton, WaitingFor } from '@/components/flow/FlowCard';
import { TestQuerySettings } from '@/components/flow/TestQuerySettings';
import { Badge, Button, Checkbox, NumberField, RadioList, Segmented, SelectField, type Tone } from '@/components/ui';
import type { ProbeApi, ProbeApplyResult, ProbeStatus } from '@/hooks/use-advisor';
import type { FlowApi, SecurityState } from '@/hooks/use-flow';
import { clockTime, costArrival, EVENTS_LAG_SECONDS } from '@/lib/advisor/probe-apply';
import type { ProbeSettings } from '@/lib/advisor/probe-settings';
import { sourceName, type BaselineSourceId } from '@/lib/advisor/baseline';
import {
  MEASURE_ADVICE,
  TOKEN_BASIS_WARNING,
  atMeteringFloor,
  basisLine,
  basisName,
  explainAgentBasis,
  explainAgentBilling,
  explainAgentCost,
  explainAgentQuestions,
  explainAgentReference,
  explainAgentRow,
  explainAgentRows,
  explainAgentToken,
  explainBases,
  explainBurst,
  explainByHandQueryCost,
  explainCounting,
  explainCostDays,
  explainDaysBehind,
  explainEventsDelay,
  explainHeavy,
  explainHistoryWindow,
  explainMetricsDelay,
  explainOutcomes,
  explainProbeAverage,
  explainProbeProgress,
  explainQueriesPerQuestion,
  explainQueryCost,
  explainQuestionDax,
  explainRls,
  explainRlsApplies,
  explainRlsInHistory,
  explainWithoutUser,
  explainXmla,
  historyLine,
  measuredDaxLine,
  measuredDetail,
  overDays,
  p95Missing,
  seenIn,
} from '@/lib/explain/cost';
import { explainPilotQuestions } from '@/lib/explain/pilot';
import { countText, cuText, dayText, percent, plural, totalText, utcDayText } from '@/lib/explain/text';
import type { Explanation } from '@/lib/explain/types';
import { crossCheckOfPlan } from '@/lib/flow/cost-checks';
import { FIRM_AGENT_QUESTIONS } from '@/lib/flow/confidence';
import type { DaxSource } from '@/lib/flow/evidence';
import { availableBases, daxUsable, MIN_AGENT_REQUESTS, MIN_QUERIES, type AgentUse, type Burst, type Calibration, type CostBasis } from '@/lib/flow/history';
import type { ModelChoice } from '@/lib/flow/models';
import { modelProfileId, type AgentChange } from '@/lib/flow/workloads';
import { agentFromRows, agentRowsSource, measuredAgentOf, measuredDaxOf } from '@/lib/planner/agent-basis';
import { DEFAULT_RLS_EXTRA_PCT, MAX_RLS_EXTRA_PCT, daxMean, rlsFactor } from '@/lib/planner/dax-cost';
import { formatInt, formatPrecision } from '@/lib/planner/format';
import { tokenCuSeconds } from '@/lib/planner/profiles';
import type { AgentBasis, CostProfile, ParametricProfile } from '@/lib/planner/types';

type CostFlow = Pick<
  FlowApi,
  | 'source'
  | 'testQueries'
  | 'eventsConnected'
  | 'selected'
  | 'history'
  | 'calibrations'
  | 'calibrationsPicked'
  | 'calibrationsAll'
  | 'costDays'
  | 'setCostDays'
  | 'security'
  | 'cost'
  | 'daxSources'
  | 'pilot'
  | 'chooseHistory'
  | 'editCost'
  | 'retryHistory'
  | 'readiness'
>;

/** The average cost of a query a profile holds, which is what the forecast adds up. */
const meanOf = (profile: ParametricProfile) => daxMean(profile.daxCuMedian, profile.daxCuP95);

/** The two numbers that make the DAX cost of a question, and what they come to. */
function QueryFields({
  mean,
  queries,
  rlsExtraPct,
  measured = false,
  costTip,
  onMean,
  onQueries,
}: {
  mean: number;
  queries: number;
  /** The extra cost planned for row-level security, when it applies. */
  rlsExtraPct?: number;
  /** A measurement of the data agent set the queries per question: they are not an assumption. */
  measured?: boolean;
  /** Where the cost of a query comes from. */
  costTip: Explanation;
  onMean: (mean: number) => void;
  onQueries: (queries: number) => void;
}) {
  const factor = rlsFactor(rlsExtraPct);
  const secured = rlsExtraPct !== undefined && rlsExtraPct > 0;
  return (
    <>
      <div className="grid grid-cols-2 gap-300">
        <NumberField
          label="Cost of a query"
          unit="CU-s"
          blankWhenZero
          placeholder="Not measured yet"
          min={0}
          max={1_000_000}
          value={mean}
          onChange={onMean}
          info={costTip}
        />
        <NumberField
          label="Queries per question"
          hint={measured ? 'Set by your measurement of the data agent.' : 'An assumption: the app does not measure it.'}
          min={1}
          max={100}
          value={queries}
          onChange={onQueries}
          info={explainQueriesPerQuestion(queries, { measured })}
        />
      </div>
      {mean > 0 ? (
        <div data-explains="" className="flex items-start gap-100">
          <p aria-live="polite" className="tabular min-w-0 flex-1 text-200 leading-300 text-muted-foreground">
            A question runs {countText(queries)} {queries === 1 ? 'query' : 'queries'}: {countText(queries)} × {cuText(mean)}
            {secured ? ` × ${countText(factor)} for row-level security` : ''} = about {cuText(mean * queries * factor)} of DAX.
          </p>
          <InfoTip tip={explainQuestionDax({ queries, mean, rlsExtraPct })} />
        </div>
      ) : null}
    </>
  );
}

/**
 * Whether row-level security applies to the people who will ask. Nothing the app can read measures what it costs
 * (the data sources record a cost per user or per day, not per role; test queries run as the owner, who bypasses
 * roles), so it is a percentage the admin can see and change, not a measurement. It is offered for a cost that no
 * real user's queries measured (test queries, a typed number), which has no roles in it.
 */
function RlsOption({
  rlsExtraPct,
  security,
  fromHistory,
  dataSource,
  onChange,
}: {
  rlsExtraPct: number | undefined;
  security: SecurityState | undefined;
  /** The cost is read from the history: the box only shows, with a warning, when the plan already holds an extra. */
  fromHistory: boolean;
  dataSource: BaselineSourceId;
  onChange: (rlsExtraPct: number | null) => void;
}) {
  const applies = rlsExtraPct !== undefined;
  let note: string | null = null;
  if (security?.status === 'reading') note = 'Asking Power BI whether this model defines roles…';
  else if (security?.status === 'known') {
    if (!security.rls) note = 'Power BI reports that this model defines no roles.';
    else
      note = fromHistory
        ? 'Power BI reports that this model defines roles. The history already has their cost for the queries that report viewers ran, so this may count them twice.'
        : 'Power BI reports that this model defines roles.';
  } else if (security?.status === 'unknown') note = 'The app could not check whether this model defines roles.';
  const rolesKnown = security?.status === 'known' ? security.rls : null;

  return (
    <div className="flex flex-col gap-200 border-t border-border pt-200">
      <Checkbox
        label="Row-level security applies to the people who will ask"
        hint={note}
        checked={applies}
        onChange={(checked) => onChange(checked ? DEFAULT_RLS_EXTRA_PCT : null)}
        info={explainRlsApplies(rolesKnown)}
      />
      {applies ? (
        <>
          <NumberField
            label="Extra cost with row-level security"
            unit="%"
            integer
            min={0}
            max={MAX_RLS_EXTRA_PCT}
            value={rlsExtraPct}
            onChange={(next) => onChange(next)}
            info={explainRls(rlsExtraPct)}
          />
          <p className="text-200 leading-300 text-muted-foreground">
            A planning assumption, not a measurement: no figure is published, and{' '}
            {dataSource === 'fuam'
              ? 'FUAM keeps the queries of a model as a total per day, so it holds no cost per role.'
              : 'the Capacity Metrics app records what queries cost per user, not per role.'}{' '}
            Test queries run as the app owner, who bypasses roles, so they leave it out. Simple role filters add little; dynamic security on large tables can add much more.
          </p>
        </>
      ) : null}
    </div>
  );
}

/**
 * What the history holds about row-level security, said in a line instead of a box: the queries it counts that role
 * members ran have their roles in their cost, so nothing is added to it. The data source records who ran a
 * query at most, not under which role, and owners and editors bypass roles, so it cannot say how many those were.
 */
function RlsInHistoryNote({ dataSource }: { dataSource: BaselineSourceId }) {
  return (
    <p className="border-t border-border pt-200 text-200 leading-300 text-muted-foreground">
      This model defines roles. Their cost is in the history for the queries that report viewers ran; {sourceName(dataSource)} does not record roles, so it cannot say how many those were.{' '}
      <InfoTip tip={explainRlsInHistory(dataSource)} />
    </p>
  );
}

/**
 * Row-level security, only where it can change the plan: a box for a cost that no real user's queries measured
 * (when Power BI says the model defines roles, or cannot say), a line for a history cost on a model with roles, and
 * nothing for a model without roles. An extra the plan already holds is always shown, so that it can be taken off.
 */
function RlsSection({
  rlsExtraPct,
  security,
  fromHistory,
  dataSource,
  onChange,
}: {
  rlsExtraPct: number | undefined;
  security: SecurityState | undefined;
  fromHistory: boolean;
  dataSource: BaselineSourceId;
  onChange: (rlsExtraPct: number | null) => void;
}) {
  if (rlsExtraPct === undefined) {
    const rolesKnown = security?.status === 'known' ? security.rls : null;
    if (fromHistory) return rolesKnown ? <RlsInHistoryNote dataSource={dataSource} /> : null;
    // Until Power BI has answered there is nothing to offer, and a model without roles has nothing to plan for.
    if (security === undefined || security.status === 'reading' || rolesKnown === false) return null;
  }
  return <RlsOption rlsExtraPct={rlsExtraPct} security={security} fromHistory={fromHistory} dataSource={dataSource} onChange={onChange} />;
}

/**
 * Says which operations were left out of the figures because the Capacity Metrics app attributes them to no user:
 * it does not say why (answers from a cache and work the service started are both possible, and it has no cache
 * flag), they cost next to nothing, and counted they would pull the average down. A cached answer that the app
 * attributes to a user stays in the figures, so the note says that too. Said only when they are a visible share of
 * what the hourly table counts.
 */
function WithoutUserNote({ dax, days }: { dax: Calibration['dax']; days: number }) {
  const without = dax.withoutUser;
  if (!without || without.operations / (without.operations + dax.queries) < 0.05) return null;
  return (
    <p className="rounded-lg bg-muted p-300 text-200 leading-300 text-foreground">
      {plural(without.operations, 'operation', 'operations')} on this model had no user and cost {cuText(without.cuSeconds)} in all: they are not counted. They may be requests the capacity rejected
      while it was throttling (those never start), answers from a cache or work the service started; the app does not say which. The figures are over the{' '}
      {plural(dax.queries, 'query', 'queries')} someone ran, including any answered from the cache. <InfoTip tip={explainWithoutUser(dax, days)} />
    </p>
  );
}

/**
 * Says how many of the model's queries never started, and that they are not in the average. FUAM counts every
 * operation of a day, among them those the capacity rejected while it was throttling: they cost nothing, so counted
 * they would pull the average down. They are also a fact about the capacity, so the note says them in plain numbers.
 * Failed queries ran and used capacity, so they stay in; the note says that when there are many.
 */
function OutcomesNote({ dax, days }: { dax: Calibration['dax']; days: number }) {
  const o = dax.outcomes;
  if (!o) return null;
  const never = o.rejected + o.invalid;
  const manyFailed = o.executed > 0 && o.failed / o.executed >= 0.05;
  if (never === 0 && !manyFailed) return null;
  return (
    <p className={never > 0 ? 'rounded-lg bg-warning/10 p-300 text-200 leading-300 text-foreground' : 'rounded-lg bg-muted p-300 text-200 leading-300 text-foreground'}>
      {never > 0 ? (
        <>
          {formatInt(never)} of the {plural(o.requested, 'query', 'queries')} counted on this model never started: the capacity {o.rejected > 0 ? 'rejected' : 'refused'} them{o.rejected > 0 ? ' while it was throttling' : ''}. They
          cost nothing, so they are not counted: the average is over the {formatInt(o.executed)} that ran ({totalText(dax.cuSeconds)} CU-s ÷ {formatInt(o.executed)} = {dax.mean === null ? 'n/a' : cuText(dax.mean)}).{' '}
        </>
      ) : null}
      {manyFailed ? (
        <>
          {formatInt(o.failed)} of the {formatInt(o.executed)} queries that ran failed. They used capacity, so they are counted.{' '}
        </>
      ) : null}
      <InfoTip tip={explainOutcomes(dax, days)} />
    </p>
  );
}

/**
 * Says what an operation is in the history: Fabric records a query only when it lasted about 16 ms or more, so the
 * average per operation is a ceiling for a typical query, and the service's loads of an idle model are operations
 * too. Said for every history, with the plain consequence when the average sits at the smallest cost recorded.
 */
function CountingNote({ dax, days }: { dax: Calibration['dax']; days: number }) {
  const floor = atMeteringFloor(dax.mean);
  return (
    <p className={floor ? 'rounded-lg bg-muted p-300 text-200 leading-300 text-foreground' : 'text-200 leading-300 text-muted-foreground'}>
      {floor
        ? 'This average is close to the smallest cost Fabric records for one operation: most of this model’s queries are lighter than that and are not counted one by one, so a typical query costs less than this. '
        : 'Fabric counts a query only when it lasted about 16 ms or more, so this average per operation is a ceiling for a typical query. '}
      A model load after an idle spell is counted too, and on a model that is rarely used the loads can be most of its CU seconds. <InfoTip tip={explainCounting(dax, days)} />
    </p>
  );
}

/**
 * What the plan counts when the history is FUAM's: it follows the figure chosen, since XMLA reads are another operation
 * than Query. FUAM keeps a total per day, so the average is exact and the P95 is by day, not of single queries.
 */
function fuamCountNote(basis: CostBasis, dax: Calibration['dax']): string {
  const counted =
    basis === 'xmla'
      ? 'The plan counts the XMLA Read operations that ran on the model, whoever sent them: Excel, SSMS, DAX Studio, notebooks, custom code.'
      : basis === 'reads'
        ? 'The plan counts the Query and XMLA Read operations that ran on the model, whoever sent them: all the interactive reads.'
        : 'Every Query operation that ran on the model is counted, whoever sent it: reports, REST calls, people, AI.';
  const average = basis === 'average' || basis === 'p95' ? 'each query' : 'each operation';
  const spread =
    dax.p95 !== null
      ? 'the average is exact and the P95 is by day: what a query cost on a costly day, not what a single P95 query costs.'
      : 'the plan counts the average.';
  return `${counted} Operations the capacity rejected are not. FUAM keeps a total per day, not ${average}, so ${spread} The cost of each query on its own (the heaviest, the P95 of single queries) comes from test queries, which the app reads back from the capacity events of the accelerator.`;
}

/**
 * Says that the model also has XMLA reads, which are another operation that the average of its queries does not
 * hold. Tools and applications that reach a model through the XMLA endpoint leave those, so an AI tool that connects
 * that way would be planned on the wrong operation. Only facts, and where to choose them.
 */
function XmlaNote({ dax, days, basis }: { dax: Calibration['dax']; days: number; basis: CostBasis }) {
  const x = dax.xmla;
  if (!x || x.operations === 0) return null;
  const counted = basis === 'xmla' || basis === 'reads';
  const offered = x.operations >= MIN_QUERIES;
  return (
    <p className="rounded-lg bg-muted p-300 text-200 leading-300 text-foreground">
      This model also had {plural(x.operations, 'XMLA read', 'XMLA reads')} ({totalText(x.cuSeconds)} CU-s, {x.mean === null ? 'n/a' : cuText(x.mean)} each
      {x.usersPerDay !== undefined ? `, at most ${plural(x.usersPerDay, 'user', 'users')} a day` : ''}). Tools that connect through the XMLA endpoint leave those, not Query: Excel, SSMS, DAX Studio, notebooks, custom code.{' '}
      {counted
        ? `The plan counts ${basis === 'xmla' ? 'them' : 'them with the queries'}.`
        : offered
          ? 'They are not in the average: if your AI tool connects that way, plan with “XMLA reads”, or with “All interactive reads” to count everything that read the model.'
          : 'Too few to plan on.'}{' '}
      <InfoTip tip={explainXmla(dax, days)} />
    </p>
  );
}

/**
 * Says which queries ran together and dragged the average away from what a query usually costs. Only facts: how many,
 * when, and what they averaged against the rest. What a query costs does not depend on when it ran, so this is not a
 * choice to make: it is why the average can sit far from the other figures.
 */
function RanTogetherNote({ burst, days, basis, scope }: { burst: Burst; days: number; basis: CostBasis; scope?: Calibration['dax']['scope'] }) {
  const pulls = burst.meanInside < burst.meanOutside ? 'down' : 'up';
  const plansWithAverage = basis === 'average';
  // FUAM has only daily totals: the spell is a day, or a few, and there is no P95 to plan with instead.
  const byDay = burst.unit === 'day';
  const when = byDay
    ? burst.hours === 1
      ? `on ${dayText(burst.fromUtc)}`
      : `on ${plural(burst.hours, 'day', 'days')} from ${dayText(burst.fromUtc)}`
    : `within ${plural(burst.hours, 'hour', 'hours')} from ${dayText(burst.fromUtc)}`;
  const advice = byDay ? 'type their cost or measure your own questions' : 'plan with P95 or type a number';
  return (
    <p className={plansWithAverage ? 'rounded-lg bg-warning/10 p-300 text-200 leading-300 text-foreground' : 'rounded-lg bg-muted p-300 text-200 leading-300 text-foreground'}>
      {percent(burst.share)} of these queries ({formatInt(burst.queries)}) ran {when} and averaged{' '}
      {cuText(burst.meanInside)} each. The other {formatInt(burst.outsideQueries)} averaged {cuText(burst.meanOutside)} each.{' '}
      {plansWithAverage
        ? `That pulls the average ${pulls}: if your questions will look like the others, ${advice}.`
        : 'That pulls the average away from what the others cost.'}{' '}
      <InfoTip tip={explainBurst(burst, days, scope)} />
    </p>
  );
}

/**
 * Says why there is no P95 by day when the days are too few for one: it is read from the days' averages, so it needs
 * several days with queries, and the days picked in step 2 can be one or two. The tip is the whole explanation of the
 * figures, which the choice of a figure also carries when it is shown.
 */
function P95Note({ dax, days }: { dax: Calibration['dax']; days: number }) {
  const text = p95Missing(dax);
  if (text === null) return null;
  return (
    <p data-explains="" className="text-200 leading-300 text-muted-foreground">
      {text} <InfoTip tip={explainBases(dax, days)} />
    </p>
  );
}

/**
 * The days the figure the plan holds is added up from, so what the average comes from can be read and checked against
 * FUAM: the operations that ran each day, those that never started, their CU seconds and the day's average. With
 * FUAM only (the Capacity Metrics app keeps hours, which the tip of the choice describes).
 */
function DaysBehind({ dax, basis, days }: { dax: Calibration['dax']; basis: CostBasis; days: number }) {
  const rows = basis === 'xmla' ? dax.xmla?.days : basis === 'reads' ? dax.reads?.days : dax.days;
  if (!rows || rows.length === 0) return null;
  const operations = basis === 'xmla' ? 'XMLA Read' : basis === 'reads' ? 'Query and XMLA Read' : 'Query';
  const ran = rows.reduce((sum, row) => sum + row.operations, 0);
  const never = rows.reduce((sum, row) => sum + row.neverStarted, 0);
  const cuSeconds = rows.reduce((sum, row) => sum + row.cuSeconds, 0);
  const head = 'border-b border-border py-100 pr-300 text-right font-medium';
  const cell = 'tabular border-b border-border py-100 pr-300 text-right';
  return (
    <details data-explains="" className="text-200 leading-300">
      <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
        Day by day: what the figure is added up from ({plural(rows.length, 'day', 'days')}
        {dax.scope ? `, ${dax.scope.picked === 1 ? 'the day' : 'the days'} you picked` : ''})
      </summary>
      <div className="mt-100 flex items-center gap-100 text-muted-foreground">
        <span>FUAM’s total for each day (UTC): the {operations} operations of this model.</span>
        <InfoTip tip={explainDaysBehind(dax, basis, days)} label="the days behind this figure" />
      </div>
      <div className="mt-100 overflow-x-auto" tabIndex={0}>
        <table className="w-full min-w-max border-collapse">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th scope="col" className="border-b border-border py-100 pr-300 font-medium">Day</th>
              <th scope="col" className={head}>Ran</th>
              <th scope="col" className={head}>Never started</th>
              <th scope="col" className={head}>CU-s</th>
              <th scope="col" className="border-b border-border py-100 text-right font-medium">Per query</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.day}>
                <th scope="row" className="border-b border-border py-100 pr-300 text-left font-normal">{utcDayText(row.day)}</th>
                <td className={cell}>{formatInt(row.operations)}</td>
                <td className={cell}>{formatInt(row.neverStarted)}</td>
                <td className={cell}>{totalText(row.cuSeconds)}</td>
                <td className="tabular border-b border-border py-100 text-right">{row.operations > 0 ? cuText(row.cuSeconds / row.operations) : '—'}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-medium">
              <th scope="row" className="py-100 pr-300 text-left">All</th>
              <td className="tabular py-100 pr-300 text-right">{formatInt(ran)}</td>
              <td className="tabular py-100 pr-300 text-right">{formatInt(never)}</td>
              <td className="tabular py-100 pr-300 text-right">{totalText(cuSeconds)}</td>
              <td className="tabular py-100 text-right">{ran > 0 ? cuText(cuSeconds / ran) : '—'}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </details>
  );
}

/**
 * Which figure of the history the plan counts as the cost of a query. The forecast adds costs up, so the average is
 * the expected load; the others are there to see how far the answer moves when queries cost more: a cautious plan
 * (P95), and a worst case (the heaviest). Each row says what its figure is, so figures that differ are not a puzzle.
 * Choosing one writes it into the plan, and the admin can still type their own.
 */
function CostBasisChooser({
  dax,
  days,
  selected,
  outside,
  onChoose,
}: {
  dax: Calibration['dax'];
  /** The days of history the figures are read from. */
  days: number;
  /** The figure the plan holds, or null when it holds test queries, your questions, a number the admin typed, or nothing. */
  selected: CostBasis | null;
  /** What the plan holds instead of the history, for the line under the choice. */
  outside: 'test queries' | 'your questions' | 'your number' | 'your measurement' | 'nothing' | null;
  onChoose: (basis: CostBasis) => void;
}) {
  const options = availableBases(dax);
  // One figure is nothing to choose between, unless the plan holds something else: the choice is then the way back to the history.
  if (options.length === 0 || (options.length < 2 && selected !== null)) return null;
  const heavy = dax.heavy;
  return (
    <div className="flex flex-col gap-200">
      <RadioList
        legend="Plan with"
        value={selected}
        onChange={onChoose}
        options={options.map((o) => ({ value: o.basis, label: basisName(o.basis, dax), figure: cuText(o.cuSeconds), description: basisLine(o.basis, dax) }))}
        info={explainBases(dax, days)}
      />
      {selected === null ? (
        <p aria-live="polite" className="text-200 leading-300 text-muted-foreground">
          {outside === 'nothing' ? 'The plan holds no cost for this model.' : `The plan holds ${outside ?? 'another number'}, not the history.`} Pick one of these to use the history.
        </p>
      ) : null}
      {heavy ? (
        <p className="text-200 leading-300 text-muted-foreground">
          {heavy.complete ? '' : 'At least '}
          {plural(heavy.count, 'costly query', 'costly queries')} ({cuText(heavy.min)} and more) {heavy.count === 1 ? 'is' : 'are'} {percent(heavy.count / Math.max(dax.queries, 1))} of
          the queries and {heavy.count === 1 ? 'carries' : 'carry'} {percent(heavy.cuSeconds / Math.max(dax.cuSeconds, 1e-9))} of the CU-s. <InfoTip tip={explainHeavy(dax)} />
        </p>
      ) : null}
    </div>
  );
}

/**
 * Which days the cost of a query is read from: the days picked in step 2, so the load and the cost of a query describe the
 * same days, or every day of the history, which gives a steadier average when the days picked hold few queries. With one
 * model the figures of both are shown beside the choice, so it is made knowing what it changes.
 */
function CostDaysChoice({
  costDays,
  models,
  picked,
  every,
  days,
  onChange,
}: {
  costDays: CostFlow['costDays'];
  models: ModelChoice[];
  picked: Record<string, Calibration>;
  every: Record<string, Calibration>;
  days: number;
  onChange: (choice: CostFlow['costDays']['choice']) => void;
}) {
  const one = models.length === 1 ? models[0] : null;
  const pickedDax = one ? picked[one.id]?.dax : undefined;
  const everyDax = one ? every[one.id]?.dax : undefined;
  const withQueries = (dax: Calibration['dax'] | undefined) => (dax?.days ?? []).filter((day) => day.operations > 0).length;
  const ran = (dax: Calibration['dax']) => (dax.queries > 0 ? `${plural(dax.queries, 'query', 'queries')} ran` : 'No query ran');
  const figure = (dax: Calibration['dax'] | undefined) => (dax?.mean != null ? cuText(dax.mean) : '—');

  const pickedLine = pickedDax
    ? `${ran(pickedDax)} on ${costDays.label}${pickedDax.queries > 0 && withQueries(pickedDax) < costDays.days ? `, with queries on ${formatInt(withQueries(pickedDax))} of ${costDays.days === 1 ? 'it' : 'them'}` : ''}.`
    : `${costDays.label}.`;
  const everyLine = everyDax
    ? `${ran(everyDax)} over the last ${plural(days, 'day', 'days')}${everyDax.queries > 0 ? `, with queries on ${formatInt(withQueries(everyDax))} of them` : ''}, today so far included.`
    : `The last ${plural(days, 'day', 'days')}, today so far included.`;

  return (
    <RadioList
      legend="Read the cost of a query from"
      value={costDays.choice}
      onChange={onChange}
      options={[
        { value: 'picked', label: costDays.days === 1 ? 'The day you picked in step 2' : 'The days you picked in step 2', figure: one ? figure(pickedDax) : plural(costDays.days, 'day', 'days'), description: pickedLine },
        { value: 'all', label: 'Every day read', figure: one ? figure(everyDax) : plural(days, 'day', 'days'), description: everyLine },
      ]}
      info={explainCostDays({ days, label: costDays.label, offsetHours: costDays.offsetHours })}
    />
  );
}

interface QueryCostCardProps {
  model: ModelChoice;
  /** Name the model: several are chosen. */
  named: boolean;
  profile: ParametricProfile | null;
  calibration: Calibration | null;
  /** What the history measured for this model over every day, when the figures above are limited to the days picked. */
  everyDay: Calibration | null;
  security: SecurityState | undefined;
  source: DaxSource | undefined;
  /** Where the history is read from. */
  dataSource: BaselineSourceId;
  days: number;
  historyStatus: CostFlow['history']['status'];
  acceptThin: boolean;
  flow: Pick<CostFlow, 'editCost' | 'chooseHistory' | 'setCostDays'>;
}

/** What one model's queries cost: the average the forecast uses, where it comes from, and what to do about it. */
function QueryCostCard({ model, named, profile, calibration, everyDay, security, source, dataSource, days, historyStatus, acceptThin, flow }: QueryCostCardProps) {
  if (!profile) return null;
  const mean = meanOf(profile);
  const dax = calibration?.dax;
  const kind = source?.kind ?? 'none';

  // Nothing is assumed: until the history, test queries or the admin give a number the card says so and the field is empty.
  let tone: Tone = 'warning';
  let badge = 'Not measured';
  let text: ReactNode = 'Not measured yet. Read it from the history, measure it with test queries, or type it.';
  if (source?.kind === 'history') {
    tone = source.thin ? 'warning' : 'success';
    badge = source.thin ? 'Thin sample' : 'Measured';
    text = dax
      ? historyLine(source.basis, dax, days, dataSource)
      : `${plural(source.queries, 'query', 'queries')} on this model in the last ${days} days.`;
  } else if (kind === 'probes') {
    tone = 'success';
    badge = 'Measured';
    text = source?.kind === 'probes' && source.quality?.questions ? 'Measured with your own questions on the model.' : 'Measured with test queries on the model.';
  } else if (kind === 'own') {
    tone = 'neutral';
    badge = 'Your number';
    text = 'Typed by you.';
  } else if (kind === 'measurement') {
    const set = measuredDaxOf(profile);
    const measured = measuredAgentOf(profile);
    tone = measured && measured.questions >= FIRM_AGENT_QUESTIONS ? 'success' : 'warning';
    badge = tone === 'success' ? 'Measured' : 'Few questions';
    text = set && measured ? measuredDaxLine(measured, set) : 'Set by your measurement of the data agent.';
  } else if (historyStatus === 'reading') {
    badge = 'Reading';
    text = 'Reading what this model’s queries cost…';
  } else if (historyStatus === 'failed') {
    text = 'The history could not be read, so there is no figure yet. Try again, measure it with test queries, or type it.';
  } else if (dax && dax.sufficiency === 'thin') {
    text = `Only ${plural(dax.queries, 'query', 'queries')} seen ${seenIn(dax, days)}, too few to rely on. Use them anyway, measure it with test queries, or type it.`;
  } else if (dax && dax.sufficiency === 'none') {
    text = `No queries seen on this model ${seenIn(dax, days)}. Measure it with test queries, or type it.`;
  }

  const usable = dax !== undefined && daxUsable(dax, acceptThin);
  const showThinAction = kind === 'none' && dax?.sufficiency === 'thin' && !acceptThin;
  // The days picked hold too few queries (or none) and every day holds more: reading every day is a click away.
  const widerSample = everyDay?.dax ?? null;
  const showReadAll = kind === 'none' && dax?.scope !== undefined && widerSample !== null && widerSample.queries > dax.queries && dax.sufficiency !== 'enough';
  const costTip = explainQueryCost({
    kind,
    basis: source?.kind === 'history' ? source.basis : undefined,
    dax,
    days,
    thin: source?.kind === 'history' && source.thin,
    source: dataSource,
    questions: source?.kind === 'probes' && source.quality?.questions !== undefined,
    ...(kind === 'measurement' && measuredAgentOf(profile) ? { measurement: { questions: measuredAgentOf(profile)!.questions, measuredOn: measuredAgentOf(profile)!.measuredOn } } : {}),
  });

  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-200 rounded-lg border border-border p-300">
      <legend className={named ? 'px-100 text-300 leading-300 font-medium text-foreground' : 'sr-only'}>{model.name}</legend>
      <QueryFields
        mean={mean}
        queries={profile.queriesPerQuestion}
        rlsExtraPct={profile.rlsExtraPct}
        measured={measuredDaxOf(profile) !== null}
        costTip={costTip}
        onMean={(next) => flow.editCost(model.id, { mean: next })}
        onQueries={(next) => flow.editCost(model.id, { queriesPerQuestion: next })}
      />
      <div data-explains="" className="flex flex-wrap items-center gap-200">
        <Badge tone={tone}>{badge}</Badge>
        <span className="min-w-0 text-200 leading-300 text-muted-foreground">{text}</span>
      </div>
      {usable && dax ? (
        <CostBasisChooser
          dax={dax}
          days={days}
          selected={source?.kind === 'history' ? source.basis : null}
          outside={kind === 'probes' ? (source?.kind === 'probes' && source.quality?.questions ? 'your questions' : 'test queries') : kind === 'own' ? 'your number' : kind === 'measurement' ? 'your measurement' : kind === 'none' ? 'nothing' : null}
          onChoose={(basis) => flow.chooseHistory({ modelId: model.id, basis })}
        />
      ) : null}
      {source?.kind === 'history' && dataSource === 'fuam' && dax ? <P95Note dax={dax} days={days} /> : null}
      {source?.kind === 'history' && dax ? <WithoutUserNote dax={dax} days={days} /> : null}
      {source?.kind === 'history' && dax ? <OutcomesNote dax={dax} days={days} /> : null}
      {source?.kind === 'history' && dax ? <XmlaNote dax={dax} days={days} basis={source.basis} /> : null}
      {source?.kind === 'history' && dax?.burst ? <RanTogetherNote burst={dax.burst} days={days} basis={source.basis} scope={dax.scope} /> : null}
      {source?.kind === 'history' && dax && (source.basis === 'average' || source.basis === 'reads') ? <CountingNote dax={dax} days={days} /> : null}
      {source?.kind === 'history' && dataSource === 'fuam' && dax ? <p className="text-200 leading-300 text-muted-foreground">{fuamCountNote(source.basis, dax)}</p> : null}
      {source?.kind === 'history' && dataSource === 'fuam' && dax ? <DaysBehind dax={dax} basis={source.basis} days={days} /> : null}
      {showThinAction || showReadAll ? (
        <div className="flex flex-wrap gap-200">
          {showThinAction && dax ? (
            <Button size="sm" onClick={() => flow.chooseHistory({ acceptThin: true, modelId: model.id })}>
              Use these {formatInt(dax.queries)} anyway
            </Button>
          ) : null}
          {showReadAll && widerSample ? (
            <Button size="sm" onClick={() => flow.setCostDays('all')}>
              Read all {days} days instead ({plural(widerSample.queries, 'query', 'queries')})
            </Button>
          ) : null}
        </div>
      ) : null}
      {kind !== 'none' ? (
        <RlsSection
          rlsExtraPct={profile.rlsExtraPct}
          security={security}
          fromHistory={kind === 'history'}
          dataSource={dataSource}
          onChange={(next) => flow.editCost(model.id, { rlsExtraPct: next })}
        />
      ) : null}
    </fieldset>
  );
}

/** What the data agent's own cost is, as the plan holds it. */
export interface AgentCostValue {
  counted: boolean;
  /** CU seconds per question, or null when a pilot's measured questions stand in for it. */
  cuSeconds: number | null;
  /** What the figure rests on (a measurement, the billing rows of the capacity's agents, the tokens), while the plan still holds the figure it gave. */
  basis?: AgentBasis | null;
  /** The forecast draws the agent's cost from the questions of that measurement (they are still there and still average the figure). */
  questionsKept?: boolean;
  /** The agent is billed on demand (preview), not to the capacity. */
  onDemand?: boolean;
}

interface AgentReference {
  summary: Calibration['agent'];
  agents: AgentUse[];
  /** The days of history the summary covers. */
  days: number;
}

/** What a question sends and receives, in tokens: the numbers the published rates are applied to. */
interface AgentTokens {
  input: number;
  cachedPct: number;
  output: number;
}

/** A number of billing rows, to two decimals at most: "2.2". */
const formatDecimal = (value: number) => (Math.round(value * 100) / 100).toLocaleString('en-US');

/** Where the cost of a data agent question comes from: a measurement of the agent, the tokens it uses, or the billing rows of the data agents the capacity already runs. */
type AgentChoice = 'measured' | 'tokens' | 'agents';

/** The tokens of a basis, as the fields hold them. */
const tokensOfBasis = (basis: AgentBasis | null | undefined): AgentTokens =>
  basis?.kind === 'tokens' ? { input: basis.inputTokens, cachedPct: basis.cachedSharePct, output: basis.outputTokens } : { input: 0, cachedPct: 0, output: 0 };
/** The CU seconds of one question for these tokens at the published rates, in whole seconds as the plan holds it. */
const tokensCost = (tokens: AgentTokens) => Math.round(tokenCuSeconds(tokens.input, tokens.cachedPct / 100, tokens.output));

/** What the plan keeps of tokens that gave a cost: the numbers, so the fields hold them again and the confidence says the basis understates. */
const tokensBasisOf = (tokens: AgentTokens, cuSeconds: number): AgentBasis => ({ kind: 'tokens', cuSeconds, inputTokens: tokens.input, cachedSharePct: tokens.cachedPct, outputTokens: tokens.output });

/** The sum behind that cost, spelled out, so the admin sees which tokens move it and by how much. */
function tokensSum(tokens: AgentTokens): string {
  const cached = (tokens.input * tokens.cachedPct) / 100;
  const uncached = tokens.input - cached;
  const part = (count: number, rate: number) => formatInt(Math.round((count * rate) / 1000));
  return (
    `A question reads ${formatInt(Math.round(uncached))} tokens at 100 CU-s per 1,000 and ${formatInt(Math.round(cached))} cached tokens at 10, ` +
    `and writes ${formatInt(tokens.output)} at 400: ${part(uncached, 100)} + ${part(cached, 10)} + ${part(tokens.output, 400)} = about ${formatInt(tokensCost(tokens))} CU-s.`
  );
}

/**
 * The data agent's own cost is optional. A Fabric data agent bills its tokens to the capacity as a background
 * operation, usually far more than the DAX it writes, so it is a separate choice with its own numbers: the cost
 * of a question in CU seconds. It is a measurement of the agent, or it follows from the tokens a question uses, at the
 * published rates (the admin changes the tokens and the cost follows at once), or it is the cost of a billing row of the
 * data agents the capacity already runs times the billing rows a question leaves, which only the admin can say: those
 * agents are not necessarily the ones planned, and no source counts questions, so that is a choice to make and not a
 * recommendation.
 */
function AgentCostSection({
  agent,
  reference,
  pilot,
  measurement,
  onChange,
}: {
  agent: AgentCostValue;
  reference: AgentReference | null;
  /** The measured questions of a pilot, when the plan rests on one. */
  pilot: { questions: number; withAgent: boolean } | null;
  /** What the admin can do with a measurement of the agent. */
  measurement: MeasurementApi;
  onChange: (change: AgentChange) => void;
}) {
  const planBasis = agent.basis ?? null;
  const measured = planBasis?.kind === 'measured' ? planBasis : null;
  // Nothing is assumed: the tokens start empty, and a cost that is not set yet blocks the forecast until it is.
  const [tokensTyped, setTokens] = useState<AgentTokens>(() => tokensOfBasis(planBasis));
  const [rowsTyped, setRowsTyped] = useState(() => (planBasis?.kind === 'rows' ? planBasis.rowsPerQuestion : 0));
  const [questionsTyped, setQuestionsTyped] = useState(0);
  // A choice with nothing to hold yet (no tokens typed, no rows said) leaves no basis in the plan: this remembers it. Tokens come first.
  const [pick, setPick] = useState<'tokens' | 'agents' | null>('tokens');
  // What the plan holds wins over what was typed before it changed under the fields (a scenario file loaded meanwhile).
  const tokens = planBasis?.kind === 'tokens' ? tokensOfBasis(planBasis) : tokensTyped;
  const fromTokens = tokensCost(tokens);
  const summary = reference?.summary ?? null;
  const rowsSource = summary !== null && reference ? agentRowsSource(summary, reference.days) : null;
  const perRow = rowsSource ? Math.round(rowsSource.perRowCuSeconds) : null;
  const held = agent.cuSeconds;
  // What the plan rests on is what it says it does, while it holds the figure that basis gave: a number typed by the admin is none.
  let basis: AgentChoice | null = null;
  if (measured !== null) basis = 'measured';
  else if (planBasis?.kind === 'tokens') basis = 'tokens';
  else if (planBasis?.kind === 'rows') basis = 'agents';
  else if (pick !== null && (held === null || held <= 0)) basis = pick;
  // The questions typed count only while they are what the plan's rows came from.
  const questionsActive =
    questionsTyped > 0 && rowsSource !== null && (planBasis?.kind !== 'rows' || Math.abs(rowsSource.rows / questionsTyped - planBasis.rowsPerQuestion) < 1e-6) ? questionsTyped : 0;
  const rowsShown = questionsActive > 0 && rowsSource ? rowsSource.rows / questionsActive : planBasis?.kind === 'rows' ? planBasis.rowsPerQuestion : rowsTyped;
  // The figure explains itself from the basis the plan holds, whether or not the history of the capacity is read just now.
  const explainSummary =
    summary ?? (planBasis?.kind === 'rows' ? { sufficiency: 'enough' as const, cuSeconds: planBasis.perRowCuSeconds, requests: planBasis.rows, agents: planBasis.agents, range: null } : null);
  const explainDays = reference?.days ?? (planBasis?.kind === 'rows' ? planBasis.days : undefined);

  const editTokens = (change: Partial<AgentTokens>) => {
    const next = { ...tokens, ...change };
    const cost = tokensCost(next);
    setTokens(next);
    onChange(cost > 0 ? { cuSeconds: cost, basis: tokensBasisOf(next, cost) } : { cuSeconds: 0 });
  };

  const applyRows = (typed: { rowsPerQuestion?: number; questions?: number }) => {
    const result = rowsSource ? agentFromRows(rowsSource, typed) : null;
    onChange(result ? { cuSeconds: result.cuSeconds, basis: result.basis } : { cuSeconds: 0 });
  };

  const options: { value: AgentChoice; label: string }[] = [{ value: 'tokens', label: fromTokens > 0 ? `Tokens · ${formatInt(fromTokens)}` : 'Tokens' }];
  if (perRow !== null) options.push({ value: 'agents', label: `This capacity’s agents · ${formatInt(perRow)} CU-s a billing row` });
  let tone: Tone = 'neutral';
  let badge = 'Your number';
  let text = 'Typed by you.';
  if (held !== null && held <= 0) {
    tone = 'warning';
    badge = 'Not set';
    text =
      basis === 'agents'
        ? 'Not set yet: say how many billing rows a question of your agent leaves (below). The planner does not know it.'
        : 'Not set yet. Measure the agent and load the file, give the tokens a question uses, or type it. The billing rows of this capacity’s agents give it too, once you say how many rows a question leaves.';
  } else if (basis === 'measured' && measured) {
    const firm = measured.questions >= FIRM_AGENT_QUESTIONS;
    tone = firm ? 'success' : 'warning';
    badge = firm ? 'Measured' : 'Few questions';
    text = measuredDetail(measured, agent.questionsKept ?? true);
  } else if (basis === 'tokens') {
    tone = 'neutral';
    badge = 'Your estimate';
    text = tokensSum(tokens);
  } else if (basis === 'agents' && planBasis?.kind === 'rows') {
    tone = planBasis.rows >= MIN_AGENT_REQUESTS ? 'neutral' : 'warning';
    badge = planBasis.rows >= MIN_AGENT_REQUESTS ? 'From other agents' : 'Thin sample';
    text = `${formatDecimal(planBasis.rowsPerQuestion)} billing rows a question × ${formatInt(Math.round(planBasis.perRowCuSeconds))} CU-s a billing row (${plural(planBasis.rows, 'billing row', 'billing rows')} of ${plural(planBasis.agents, 'other data agent', 'other data agents')}, last ${planBasis.days} days).`;
  }

  return (
    <div id="agent-cost" className="flex flex-col gap-200 rounded-lg border border-border p-300">
      <Checkbox
        label="Also count the data agent’s own cost"
        hint="A Fabric data agent bills its LLM tokens to the capacity too, usually far more than the DAX it writes. Leave this off for an agent or skill that calls an LLM outside Fabric."
        checked={agent.counted}
        onChange={(counted) => onChange({ counted })}
      />

      {agent.counted ? (
        <>
          <Segmented
            legend="Where is the data agent billed?"
            value={agent.onDemand ? 'demand' : 'capacity'}
            onChange={(next) => onChange({ onDemand: next === 'demand' })}
            options={[
              { value: 'capacity', label: 'On this capacity' },
              { value: 'demand', label: 'On demand (preview)' },
            ]}
            info={explainAgentBilling()}
          />
          {agent.onDemand ? (
            <p data-explains="" className="text-200 leading-300 text-muted-foreground">
              Billed on demand: the agent’s CU-seconds are not on this capacity. They are shown apart in the result and the summary, and are in none of its load figures. The DAX it writes still loads the model’s capacity.
              Check in Fabric which categories are on demand: the planner cannot read it from FUAM or the Capacity Metrics app.
            </p>
          ) : null}
        </>
      ) : null}
      {agent.counted && agent.cuSeconds === null ? (
        <p className="text-200 leading-300 text-muted-foreground">
          {pilot?.withAgent ? 'Your pilot measured the data agent’s cost per question.' : 'Your pilot has no data agent cost: type the tokens of a question below to count it.'}
        </p>
      ) : null}

      {agent.counted && agent.cuSeconds !== null ? (
        <>
          <NumberField
            label="Data agent cost per question"
            unit="CU-s"
            integer
            blankWhenZero
            placeholder="Not set yet"
            min={0}
            max={10_000_000}
            value={agent.cuSeconds}
            onChange={(cuSeconds) => {
              setPick(null);
              onChange({ cuSeconds });
            }}
            info={explainAgentCost({ basis, cuSeconds: agent.cuSeconds, tokens, summary: explainSummary, days: explainDays, measured, rowsPerQuestion: planBasis?.kind === 'rows' ? planBasis.rowsPerQuestion : undefined })}
          />
          <div data-explains="" className="flex flex-wrap items-center gap-200">
            <Badge tone={tone}>{badge}</Badge>
            <span aria-live="polite" className="tabular min-w-0 text-200 leading-300 text-muted-foreground">
              {text}
            </span>
          </div>

          <AgentMeasurement measured={measured} api={measurement} />

          {/* While a measurement is held, Remove is the one way out of it: another basis is not a keystroke on a radio away. */}
          {measured === null ? (
            <Segmented
              legend="Estimate with"
              value={basis ?? 'none'}
              onChange={(next) => {
                if (next === 'tokens') {
                  setPick('tokens');
                  const cost = tokensCost(tokens);
                  onChange(cost > 0 ? { cuSeconds: cost, basis: tokensBasisOf(tokens, cost) } : { cuSeconds: 0 });
                } else if (next === 'agents') {
                  setPick('agents');
                  applyRows(questionsTyped > 0 ? { questions: questionsTyped } : { rowsPerQuestion: rowsTyped });
                }
              }}
              options={options}
              info={explainAgentBasis({ tokensCuSeconds: fromTokens, summary: rowsSource !== null ? summary : null, days: reference?.days ?? 14 })}
            />
          ) : null}

          {basis === 'tokens' ? (
            <div className="flex flex-col gap-200">
              <div className="grid grid-cols-3 gap-300">
                <NumberField label="Input tokens" integer blankWhenZero placeholder="Not set" min={0} max={5_000_000} value={tokens.input} onChange={(input) => editTokens({ input })} info={explainAgentToken('input', tokens)} />
                <NumberField label="Cached" unit="%" blankWhenZero placeholder="0" min={0} max={100} value={tokens.cachedPct} onChange={(cachedPct) => editTokens({ cachedPct })} info={explainAgentToken('cached', tokens)} />
                <NumberField label="Output tokens" integer blankWhenZero placeholder="Not set" min={0} max={5_000_000} value={tokens.output} onChange={(output) => editTokens({ output })} info={explainAgentToken('output', tokens)} />
              </div>
              <p className="rounded-lg border border-warning/40 bg-warning/10 p-300 text-200 leading-300 text-foreground">
                <strong className="font-semibold">A basis that understates the cost.</strong> {TOKEN_BASIS_WARNING} {MEASURE_ADVICE}
              </p>
              <p className="text-200 leading-300 text-muted-foreground">
                Input is everything the agent reads for one question: the question, its instructions, the instructions of the data source, example queries and the conversation so far
                (Microsoft’s page for the data agent counts all of them as input tokens). Cached input costs a tenth. Output is what it writes. The rates are Microsoft’s; the token counts
                are yours to give, nothing here guesses them. A pilot measures real questions, and “This capacity’s agents” takes the cost of a billing row of the agents of this capacity.
              </p>
            </div>
          ) : null}

          {basis === 'agents' && summary && reference && rowsSource ? (
            <div className="flex flex-col gap-200">
              <div data-explains="" className="flex items-start gap-100">
                <p className="min-w-0 flex-1 text-200 leading-300 text-muted-foreground">
                  On this capacity, {plural(summary.requests, 'billing row', 'billing rows')} of {plural(summary.agents, 'data agent', 'data agents')} cost {formatInt(perRow ?? 0)} CU-s a billing
                  row on average
                  {summary.range ? ` (from ${formatInt(summary.range.min)} to ${formatInt(summary.range.max)} by agent)` : ''}. That is the cost of a billing row, not of a question: one question
                  can leave several, and no source the planner reads counts questions. These may not be the agents you plan, so take it as a reference. Their {totalText(summary.requests * (summary.cuSeconds ?? 0))} CU-s
                  over those {reference.days} days are already part of the existing load read in step 2: the forecast adds the AI you plan on top of it.
                </p>
                <InfoTip tip={explainAgentReference(summary, reference.days)} />
              </div>
              <div className="grid grid-cols-2 gap-300">
                <NumberField
                  label="Billing rows a question leaves"
                  blankWhenZero
                  placeholder="Not set"
                  min={0}
                  max={1000}
                  value={rowsShown}
                  onChange={(rowsPerQuestion) => {
                    setRowsTyped(rowsPerQuestion);
                    setQuestionsTyped(0);
                    applyRows({ rowsPerQuestion });
                  }}
                  info={explainAgentRows(rowsSource)}
                />
                <NumberField
                  label="Or the questions those rows were for"
                  integer
                  blankWhenZero
                  placeholder="Not set"
                  min={0}
                  max={1_000_000}
                  value={questionsActive}
                  onChange={(questions) => {
                    setQuestionsTyped(questions);
                    applyRows({ questions });
                  }}
                  info={explainAgentQuestions(rowsSource)}
                />
              </div>
              {reference.agents.length > 0 ? (
                <details className="rounded-lg border border-border">
                  {/* The count is the number of agents in the line above, whose “i” explains it. */}
                  <summary data-explains="" className="cursor-pointer rounded-lg px-300 py-200 text-200 leading-300 font-medium hover:bg-hover">
                    The data agents behind this average ({reference.agents.length})
                  </summary>
                  <ul className="flex flex-col gap-100 border-t border-border p-300">
                    {reference.agents.map((a) => (
                      <li key={a.itemId} className="flex flex-wrap items-baseline justify-between gap-x-300 text-200 leading-300">
                        <span className="min-w-0 truncate font-medium text-foreground">{a.name}</span>
                        <span className="tabular text-muted-foreground">
                          <Explain tip={explainAgentRow(a, reference.days)}>
                            {plural(a.operations, 'billing row', 'billing rows')} · {a.mean === null ? '—' : formatInt(Math.round(a.mean))} CU-s a row
                          </Explain>
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

const MEASURE_HELP =
  'The advisor writes read-only queries from the model’s own tables, columns and measures: business questions spread over its facts, dimensions and measures, as many and as heavy as you chose. You approve them, the app checks every name against the model, runs them and reads what each one cost. Or give the questions your users will ask, on the Calibrate tab: the advisor writes the DAX for each one and the same steps follow.';

const NO_PROBES_ID = 'no-test-queries';

/**
 * Where the latest test queries stand: running, ran and being read back (the app asks the capacity events by itself
 * in the minutes after the run; the Capacity Metrics app needs 15 to 60 minutes and a click), or measured. The admin
 * uses the cost when it is there.
 */
function TestQueryStatus({ probe, probes }: { probe: ProbeStatus; probes: ProbeApi }) {
  const [outcome, setOutcome] = useState<ProbeApplyResult | null>(null);
  const { costs } = probe;
  const inPlan = costs !== null && probes.holdsProbeCosts(costs);
  const average = costs ? cuText(costs.averageCuSeconds) : '';

  let tone: Tone = 'neutral';
  let badge = 'Waiting';
  let spinning = false;
  let text: ReactNode = null;
  let action: ReactNode = null;
  let tip: Explanation | null = null;

  if (probe.phase === 'running') {
    badge = 'Running';
    spinning = true;
    text = `${formatInt(probe.ran)} of ${formatInt(probe.planned)} test queries on ${probe.modelName} have run.`;
    tip = explainProbeProgress(probe.ran, probe.planned);
  } else if (probe.phase === 'not-run') {
    tone = 'danger';
    badge = 'Failed';
    text = `No test query could run on ${probe.modelName}. ${probe.issue?.text ?? ''}`.trim();
  } else if (probe.phase === 'waiting') {
    const clock = probe.finishedAt ? clockTime(probe.finishedAt) : '';
    const events = probe.via === 'events';
    tip = events ? explainEventsDelay() : explainMetricsDelay();
    if (probe.reading) {
      badge = 'Reading';
      spinning = true;
    }
    const arrival = events
      ? probe.reading
        ? 'Reading what each one cost from the capacity events of the accelerator…'
        : 'What they cost is not in the capacity events yet.'
      : costArrival(probe.via, probe.finishedAt);
    text = (
      <>
        {plural(probe.ran, 'test query', 'test queries')} ran on {probe.modelName}
        {clock ? ` at ${clock}` : ''}. {arrival}
        {probe.checkedAt && probe.issue ? (
          <>
            {' '}
            {probe.issue.pending ? `Checked at ${clockTime(probe.checkedAt)}: not there yet.` : probe.issue.text}
          </>
        ) : null}
      </>
    );
    if (!probe.reading) {
      action = (
        <Button size="sm" onClick={() => void probes.checkProbeCosts()}>
          {events ? 'Check again' : 'Check the cost now'}
        </Button>
      );
    }
  } else if (costs) {
    tone = inPlan ? 'success' : 'info';
    badge = inPlan ? 'In the plan' : 'Ready to use';
    text = `${plural(costs.queries, 'test query', 'test queries')} on ${probe.modelName} cost ${average} each on average${typeof costs.precisionPct === 'number' ? ` (give or take ${formatPrecision(costs.precisionPct)})` : ''} (median ${cuText(costs.medianCuSeconds)}, P95 ${cuText(costs.p95CuSeconds)}), read from ${
      costs.source === 'events' ? 'the capacity events' : 'the Capacity Metrics app'
    }${inPlan ? '. The plan uses it.' : '.'}`;
    tip = explainProbeAverage(costs);
    if (!inPlan) {
      action = (
        <Button size="sm" variant="primary" onClick={() => setOutcome(probes.applyProbeCosts(costs))}>
          Use {average} per query
        </Button>
      );
    }
  }

  return (
    <div role="group" aria-label="Test queries" className="flex flex-col gap-200 rounded-lg border border-border bg-card p-300">
      <div className="flex flex-wrap items-center gap-200">
        <span className="text-200 leading-200 font-medium text-foreground">Test queries</span>
        <Badge tone={tone}>
          {spinning ? <LoaderCircle aria-hidden="true" className="icon-size-100 animate-spin" /> : null}
          {badge}
        </Badge>
      </div>
      <div data-explains="" className="flex items-start gap-100">
        <p className="min-w-0 flex-1 text-200 leading-300 text-muted-foreground [overflow-wrap:anywhere]">{text}</p>
        {tip ? <InfoTip tip={tip} /> : null}
      </div>
      {action ? <div>{action}</div> : null}
      {outcome && !outcome.ok ? (
        <p role="status" className="text-200 leading-300 text-destructive">
          {outcome.message}
        </p>
      ) : null}
    </div>
  );
}

/** The second way to get the cost of a query: measure it. The first is the model's history, above. */
function MeasureActions({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-200 rounded-lg border border-border p-300">
      <h4 className="text-300 leading-300 font-medium text-foreground">Or measure it</h4>
      {children}
      <p className="text-200 leading-200 text-muted-foreground">{MEASURE_HELP}</p>
    </div>
  );
}

/**
 * Step 4: what one DAX query costs on the model, by one of two ways. The model's own history gives an average the
 * forecast adds up exactly (FUAM keeps a total per day, the days to read are the admin's choice). Or test queries the
 * admin approves are run on the model and their cost is read back from the capacity events of the accelerator by the
 * app itself. The admin's own questions (Calibrate tab) are measured the same way and their average lands here, the
 * admin can type their own number, and the data agent's own cost is an
 * option below, for the admin who plans a Fabric data agent. Nothing is assumed: until a number is measured or typed
 * the fields are empty and the forecast stays a preview.
 */
export function CostStep({
  flow,
  profiles,
  agent,
  probes,
  testSettings,
  onTestSettingsChange,
  onAgentChange,
  measurement,
  onProbe,
  onPilot,
  advisorBusy,
}: {
  flow: CostFlow;
  /** The plan's cost profiles, where each chosen model's cost is held. */
  profiles: CostProfile[];
  agent: AgentCostValue;
  /** The latest test queries, and what the admin can do with their cost. */
  probes: ProbeApi;
  /** How many test queries to run and how heavy they are. */
  testSettings: ProbeSettings;
  onTestSettingsChange: (settings: ProbeSettings) => void;
  onAgentChange: (change: AgentChange) => void;
  /** What the admin can do with a measurement of the data agent. */
  measurement: MeasurementApi;
  /** Asks the advisor to measure the DAX cost of this model with test queries. */
  onProbe: (model: ModelChoice) => void;
  /** Opens the Calibrate tab, where the admin gives their own questions to measure. */
  onPilot: () => void;
  advisorBusy: boolean;
}) {
  const [probeId, setProbeId] = useState<string | null>(null);
  const { selected, history, calibrations, cost, daxSources, pilot, source, testQueries, eventsConnected } = flow;
  if (selected.length === 0) {
    return <WaitingFor>Choose a model first. What its queries cost is read from your capacity’s history.</WaitingFor>;
  }

  // Test queries run on one model at a time: the first, unless the admin picks another.
  const target = selected.find((m) => m.id === probeId) ?? selected[0];
  const probe = probes.probe;
  const probeOnChosenModel = probe !== null && selected.some((m) => m.id.toLowerCase() === probe.modelArtifactId.toLowerCase());
  const days = history.status === 'ready' ? history.history.window.days : 14;
  const reference: AgentReference | null =
    history.status === 'ready' && calibrations[selected[0].id] ? { summary: calibrations[selected[0].id].agent, agents: history.history.agents, days } : null;
  // The figures are limited to the days picked in step 2 (FUAM, when the reading has days to pick and the choice is theirs).
  const scope = flow.costDays.available && flow.costDays.choice === 'picked' ? { label: flow.costDays.label, picked: flow.costDays.days, offsetHours: flow.costDays.offsetHours } : undefined;
  // The admin's own questions against the history of the same model: how far apart two measurements of it are.
  const check = pilot ? crossCheckOfPlan({ profiles, models: selected.length, history: calibrations[selected[0].id]?.dax }) : null;

  return (
    <>
      <div data-explains="" className="flex items-start gap-100">
        <p className="min-w-0 flex-1 text-200 leading-300 text-muted-foreground">
          {source === 'fuam'
            ? `From the history: what one DAX query costs on the model is the CU-seconds of the queries that ran ${overDays({ scope }, days)} (reports, REST calls, people, a data agent’s DAX) divided by their number, read from FUAM. The forecast multiplies it by the queries each question runs.`
            : `From the history: what one DAX query costs on the model, from its last ${days} days. The forecast multiplies it by the queries each question runs.`}
        </p>
        <InfoTip tip={explainHistoryWindow(days, source, scope)} />
      </div>

      {history.status === 'reading' ? (
        <p role="status" className="flex items-center gap-200 text-200 leading-300 text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="icon-size-200 animate-spin" />
          Reading what this model’s queries cost…
        </p>
      ) : null}

      {history.status === 'failed' ? <FailureNotice failure={history.failure} actions={<RetryButton onClick={flow.retryHistory} />} /> : null}

      {history.status === 'ready' && flow.costDays.available && !pilot ? (
        <CostDaysChoice costDays={flow.costDays} models={selected} picked={flow.calibrationsPicked} every={flow.calibrationsAll} days={days} onChange={flow.setCostDays} />
      ) : null}

      {pilot ? (
        <div role="note" className="flex flex-col gap-200 rounded-lg bg-accent px-300 py-200 text-200 leading-300 text-accent-foreground">
          <p>
            The {plural(pilot.questions, 'question', 'questions')} of your pilot are in use instead of the history. <InfoTip tip={explainPilotQuestions(pilot.questions)} />
          </p>
          {check ? (
            <p data-explains="" className={check.tone === 'caution' ? 'text-foreground' : undefined}>
              {check.text}
            </p>
          ) : null}
          <div>
            <Button size="sm" onClick={() => flow.chooseHistory()}>
              Go back to the history
            </Button>
          </div>
        </div>
      ) : (
        selected.map((model) => {
          const profile = profiles.find((p) => p.id === modelProfileId(model.id));
          return (
            <QueryCostCard
              key={model.id}
              model={model}
              named={selected.length > 1}
              profile={profile?.kind === 'parametric' ? profile : null}
              calibration={calibrations[model.id] ?? null}
              everyDay={flow.calibrationsAll[model.id] ?? null}
              security={flow.security[model.id]}
              source={daxSources[model.id]}
              dataSource={source}
              days={days}
              historyStatus={history.status}
              acceptThin={cost.acceptThin}
              flow={flow}
            />
          );
        })
      )}

      <MeasureActions>
        {probe && probeOnChosenModel && probe.origin === 'test-queries' ? <TestQueryStatus probe={probe} probes={probes} /> : null}
        {selected.length > 1 ? (
          <SelectField
            label="Model to measure with test queries"
            value={target.id}
            onChange={setProbeId}
            options={selected.map((model) => ({ value: model.id, label: model.name }))}
          />
        ) : null}
        <TestQuerySettings settings={testSettings} onChange={onTestSettingsChange} disabled={advisorBusy} />
        <div className="flex flex-wrap gap-200">
          <Button size="sm" disabled={advisorBusy || !testQueries} aria-describedby={testQueries ? undefined : NO_PROBES_ID} onClick={() => onProbe(target)}>
            {selected.length > 1 ? `Measure ${target.name} with test queries` : 'Measure with test queries'}
          </Button>
          <Button size="sm" onClick={onPilot}>
            Measure your own questions
          </Button>
        </div>
        {!testQueries ? (
          <p id={NO_PROBES_ID} className="text-200 leading-300 text-muted-foreground">
            Test queries are not offered with FUAM alone: it keeps a total per day, from which what a few queries cost cannot be read back. Connect the app to the Capacity Events accelerator, which holds the cost of each
            query seconds after it ran (the README explains how), or choose the Capacity Metrics app as the source, which Microsoft does not support for this use.
          </p>
        ) : eventsConnected ? (
          <p data-explains="" className="text-200 leading-300 text-muted-foreground">
            The app reads what each test query cost from the capacity events of the accelerator by itself, {EVENTS_LAG_SECONDS.from} to {EVENTS_LAG_SECONDS.to} seconds after it ran: there is nothing to run or paste.{' '}
            <InfoTip tip={explainEventsDelay()} />
          </p>
        ) : null}
      </MeasureActions>

      <AgentCostSection agent={agent} reference={reference} pilot={pilot} measurement={measurement} onChange={onAgentChange} />
    </>
  );
}

/**
 * Step 4 when the numbers are entered by hand: the same two numbers for each cost profile of the plan, and the
 * data agent option. A model's history is not read, so the admin says what a query costs, or measures it with a pilot.
 * The fields start empty: the planner does not guess a cost.
 */
export function ByHandCost({
  profiles,
  usedProfileIds,
  agent,
  measurement,
  onProfileChange,
  onAgentChange,
  onPilot,
}: {
  profiles: CostProfile[];
  /** The profiles the plan's workloads use. */
  usedProfileIds: string[];
  agent: AgentCostValue;
  /** What the admin can do with a measurement of the data agent. */
  measurement: MeasurementApi;
  onProfileChange: (profileId: string, change: { mean?: number; queriesPerQuestion?: number }) => void;
  onAgentChange: (change: AgentChange) => void;
  onPilot: () => void;
}) {
  const used = profiles.filter((p) => usedProfileIds.includes(p.id));
  const measuredPilot = used.find((p) => p.kind === 'empirical');
  const pilot = measuredPilot?.kind === 'empirical' ? { questions: measuredPilot.samples.length, withAgent: measuredPilot.samples.some((s) => s.aiCuSeconds > 0) } : null;
  return (
    <>
      <div data-explains="" className="flex items-start gap-100">
        <p className="min-w-0 flex-1 text-200 leading-300 text-muted-foreground">
          What one DAX query costs on your model, and how many queries a question runs. Nothing is read from Fabric here and the planner does not guess it: type what a query costs, or choose a model in step 1 and measure your own questions.
        </p>
        <InfoTip tip={explainByHandQueryCost()} />
      </div>
      {used.map((profile) =>
        profile.kind === 'parametric' ? (
          <fieldset key={profile.id} className="m-0 flex min-w-0 flex-col gap-200 rounded-lg border border-border p-300">
            <legend className={used.length > 1 ? 'px-100 text-300 leading-300 font-medium text-foreground' : 'sr-only'}>{profile.name}</legend>
            <QueryFields
              mean={meanOf(profile)}
              queries={profile.queriesPerQuestion}
              measured={measuredDaxOf(profile) !== null}
              costTip={explainByHandQueryCost()}
              onMean={(mean) => onProfileChange(profile.id, { mean })}
              onQueries={(queriesPerQuestion) => onProfileChange(profile.id, { queriesPerQuestion })}
            />
            {measuredDaxOf(profile) && measuredAgentOf(profile) ? (
              <div data-explains="" className="flex items-start gap-100">
                <p className="min-w-0 flex-1 text-200 leading-300 text-muted-foreground">{measuredDaxLine(measuredAgentOf(profile)!, measuredDaxOf(profile)!)}</p>
                <InfoTip
                  tip={explainQueryCost({ kind: 'measurement', days: 14, measurement: { questions: measuredAgentOf(profile)!.questions, measuredOn: measuredAgentOf(profile)!.measuredOn } })}
                />
              </div>
            ) : null}
          </fieldset>
        ) : (
          <p key={profile.id} role="note" className="rounded-lg bg-accent px-300 py-200 text-200 leading-300 text-accent-foreground">
            {profile.name}: measured in a pilot, on {plural(profile.samples.length, 'question', 'questions')}. <InfoTip tip={explainPilotQuestions(profile.samples.length)} />
          </p>
        )
      )}
      <AgentCostSection agent={agent} reference={null} pilot={pilot} measurement={measurement} onChange={onAgentChange} />
      <div className="flex flex-col gap-200 border-t border-border pt-300">
        <div>
          <Button size="sm" onClick={onPilot}>
            Measure your own questions
          </Button>
        </div>
        <p className="text-200 leading-200 text-muted-foreground">Your own questions are run on a semantic model chosen in step 1, and what they cost replaces the number above.</p>
      </div>
    </>
  );
}
