import { CapacityStep } from '@/components/flow/CapacityStep';
import { ByHandCost, CostStep } from '@/components/flow/CostStep';
import type { MeasurementApi } from '@/components/flow/AgentMeasurement';
import { FlowCard, type FlowStatus } from '@/components/flow/FlowCard';
import { ModelStep } from '@/components/flow/ModelStep';
import { UsageStep } from '@/components/flow/UsageStep';
import { CapacitySection, type ImportedLoad } from '@/components/inputs/CapacitySection';
import { MarginSection } from '@/components/inputs/PlanningSections';
import type { ProbeApi } from '@/hooks/use-advisor';
import type { FlowApi } from '@/hooks/use-flow';
import type { ProbeSettings } from '@/lib/advisor/probe-settings';
import { daxUsable } from '@/lib/flow/history';
import { marginNote } from '@/lib/flow/cost-checks';
import type { ModelChoice } from '@/lib/flow/models';
import { agentBasisInPlan, agentCostOf, agentProfileOf } from '@/lib/flow/workloads';
import { agentSamplesOf } from '@/lib/planner/agent-basis';
import type { Baseline, Scenario, UsagePattern, Workload } from '@/lib/planner/types';

export interface FlowStepsProps {
  flow: FlowApi;
  /** The plan: what the by-hand steps edit, and what step 4 reads each model's cost from. */
  scenario: Scenario;
  onWorkloadChange: (workloadId: string, change: Partial<Workload>) => void;
  /** The admin sets the hours people ask in (step 3). */
  onUsageChange: (usage: UsagePattern) => void;
  /** The admin sets the margin on the AI's CU-seconds (step 4). */
  onMarginChange: (aiMarginPct: number) => void;
  /** The admin sets what a query costs, or how many queries a question runs, for a cost profile of the plan. */
  onProfileChange: (profileId: string, change: { mean?: number; queriesPerQuestion?: number }) => void;
  /** The admin counts the data agent's own cost, or says what a question of it costs. */
  onAgentChange: (change: { counted?: boolean; cuSeconds?: number }) => void;
  /** The admin loads a measurement of the data agent, types a measured figure, or removes the measurement. */
  measurement: MeasurementApi;
  /** The admin edits the load of the capacity by hand. */
  onBaselineChange: (baseline: Baseline) => void;
  /** The load the admin last imported from Fabric, as the plan received it. */
  lastImport: ImportedLoad | null;
  /** What the plan's load says when it was set another way (FUAM, or by hand in the dialog). Null when the flow read it. */
  otherLoadSummary: string | null;
  /** The advisor is working or waits for a decision, so it cannot take another question. */
  advisorBusy: boolean;
  /** The latest test queries on a model, and what the admin can do with their cost. */
  probes: ProbeApi;
  /** How many test queries to run and how heavy they are. */
  testSettings: ProbeSettings;
  onTestSettingsChange: (settings: ProbeSettings) => void;
  /** Opens the dialog that reads from FUAM or takes hourly values by hand. */
  onOpenImport: () => void;
  onProbe: (model: ModelChoice) => void;
  onPilot: () => void;
  /** The admin chose to enter the numbers by hand. */
  onEnterByHand: () => void;
}

function statuses(flow: FlowApi, byHand: boolean): [FlowStatus, FlowStatus, FlowStatus, FlowStatus] {
  const { readiness, catalog, selected, capacity, load, history, calibrations, cost } = flow;

  const model: FlowStatus = byHand
    ? 'done'
    : catalog.status === 'loading'
      ? 'working'
      : catalog.status === 'failed' || flow.needsCapacity
        ? 'attention'
        : selected.length > 0 && capacity
          ? 'done'
          : 'todo';
  const load2: FlowStatus = readiness.capacity ? 'done' : load.status === 'reading' ? 'working' : load.status === 'failed' ? 'attention' : 'todo';
  const usage: FlowStatus = readiness.usage ? 'done' : 'todo';
  const unmeasured = selected.some((m) => !daxUsable(calibrations[m.id]?.dax, cost.acceptThin));
  const costStatus: FlowStatus = readiness.cost
    ? 'done'
    : history.status === 'reading'
      ? 'working'
      : history.status === 'failed' || (history.status === 'ready' && unmeasured)
        ? 'attention'
        : 'todo';
  return [model, load2, usage, costStatus];
}

/** The four steps from "which model" to "what a query costs", in one column. */
export function FlowSteps({
  flow,
  scenario,
  onWorkloadChange,
  onUsageChange,
  onMarginChange,
  onProfileChange,
  onAgentChange,
  measurement,
  onBaselineChange,
  lastImport,
  otherLoadSummary,
  advisorBusy,
  probes,
  testSettings,
  onTestSettingsChange,
  onOpenImport,
  onProbe,
  onPilot,
  onEnterByHand,
}: FlowStepsProps) {
  const byHand = flow.selected.length === 0 && (flow.acks.capacity || flow.acks.usage || flow.acks.cost);
  const [modelStatus, loadStatus, usageStatus, costStatus] = statuses(flow, byHand);
  const { workloads, profiles } = scenario;
  const agentProfile = agentProfileOf(scenario);
  const agent = { ...agentCostOf(scenario), measured: agentBasisInPlan(scenario), questionsKept: agentProfile !== null && agentSamplesOf(agentProfile) !== null };

  return (
    <>
      <h2 className="sr-only">Four steps to a forecast</h2>
      {byHand ? (
        <p className="rounded-xl border border-border bg-card px-400 py-300 text-200 leading-300 text-muted-foreground">
          You are entering the numbers by hand. Choose a model in step 1 to read them from Fabric instead.
        </p>
      ) : null}

      <FlowCard id="step-model" number={1} title="Choose the semantic model" status={modelStatus}>
        <ModelStep flow={flow} onEnterByHand={onEnterByHand} />
      </FlowCard>

      <FlowCard id="step-capacity" number={2} title="Your capacity today" status={loadStatus}>
        {byHand ? (
          <CapacitySection baseline={scenario.baseline} onChange={onBaselineChange} onImport={onOpenImport} imported={lastImport} />
        ) : (
          <CapacityStep flow={flow} otherSummary={otherLoadSummary} onOpenImport={onOpenImport} />
        )}
      </FlowCard>

      <FlowCard id="step-usage" number={3} title="Expected usage" status={usageStatus}>
        <UsageStep models={flow.selected} workloads={workloads} onChange={onWorkloadChange} usage={scenario.usage} onUsageChange={onUsageChange} byHand={byHand} />
      </FlowCard>

      <FlowCard id="step-cost" number={4} title="Cost of a query" status={costStatus}>
        {byHand ? (
          <ByHandCost
            profiles={profiles}
            usedProfileIds={workloads.map((w) => w.profileId)}
            agent={agent}
            measurement={measurement}
            onProfileChange={onProfileChange}
            onAgentChange={onAgentChange}
            onPilot={onPilot}
          />
        ) : (
          <CostStep
            flow={flow}
            profiles={profiles}
            agent={agent}
            probes={probes}
            testSettings={testSettings}
            onTestSettingsChange={onTestSettingsChange}
            onAgentChange={onAgentChange}
            measurement={measurement}
            onProbe={onProbe}
            onPilot={onPilot}
            advisorBusy={advisorBusy}
          />
        )}
        {byHand || flow.selected.length > 0 ? (
          <MarginSection marginPct={scenario.policy.aiMarginPct} onChange={onMarginChange} note={marginNote(flow.confidence.input.dax, scenario.policy.aiMarginPct)} />
        ) : null}
      </FlowCard>
    </>
  );
}
