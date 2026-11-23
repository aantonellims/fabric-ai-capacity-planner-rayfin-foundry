import { InfoTip } from '@/components/Explain';
import { WaitingFor } from '@/components/flow/FlowCard';
import { UsageWindow } from '@/components/inputs/PlanningSections';
import { NumberField } from '@/components/ui';
import { explainPeople, explainQuestionsPerDay, explainQuestionsPerPerson } from '@/lib/explain/usage';
import type { ModelChoice } from '@/lib/flow/models';
import { modelWorkloadId } from '@/lib/flow/workloads';
import { formatInt } from '@/lib/planner/format';
import { LIMITS } from '@/lib/planner/constants';
import type { UsagePattern, Workload } from '@/lib/planner/types';

function UsageFields({
  title,
  showTitle,
  workload,
  onChange,
}: {
  title: string;
  showTitle: boolean;
  workload: Workload;
  onChange: (workloadId: string, change: Partial<Workload>) => void;
}) {
  const questions = workload.dailyActiveUsers * workload.questionsPerUserPerDay;
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-200 rounded-lg border border-border p-300">
      <legend className={showTitle ? 'px-100 text-300 leading-300 font-medium text-foreground' : 'sr-only'}>{title}</legend>
      <div className="grid grid-cols-2 gap-300">
        <NumberField
          label="People using it per day"
          integer
          blankWhenZero
          placeholder="e.g. 200"
          min={0}
          max={LIMITS.maxUsers}
          value={workload.dailyActiveUsers}
          onChange={(dailyActiveUsers) => onChange(workload.id, { dailyActiveUsers })}
          info={explainPeople()}
        />
        <NumberField
          label="Questions per person per day"
          blankWhenZero
          placeholder="e.g. 8"
          min={0}
          max={1000}
          value={workload.questionsPerUserPerDay}
          onChange={(questionsPerUserPerDay) => onChange(workload.id, { questionsPerUserPerDay })}
          info={explainQuestionsPerPerson()}
        />
      </div>
      <div data-explains="" className="flex items-center gap-100">
        <p aria-live="polite" className="tabular text-200 leading-200 text-muted-foreground">
          {questions > 0 ? `${formatInt(questions)} questions a day` : 'Fill in both to include this model in the forecast.'}
        </p>
        {questions > 0 ? <InfoTip tip={explainQuestionsPerDay(workload.dailyActiveUsers, workload.questionsPerUserPerDay)} /> : null}
      </div>
    </fieldset>
  );
}

/**
 * Step 3: how many people will ask, how often, and in which hours. The fields start empty on purpose: a number the admin
 * has not given must not look like one. These are estimates, so the forecast updates as they type. When the numbers
 * are entered by hand there is no model, and the fields are those of the plan's own workloads. The hours have defaults
 * for a normal working day, and are the same for every model.
 */
export function UsageStep({
  models,
  workloads,
  onChange,
  usage,
  onUsageChange,
  byHand = false,
}: {
  models: ModelChoice[];
  workloads: Workload[];
  onChange: (workloadId: string, change: Partial<Workload>) => void;
  /** The hours people ask in, with the rest of the usage pattern. */
  usage: UsagePattern;
  onUsageChange: (usage: UsagePattern) => void;
  byHand?: boolean;
}) {
  if (!byHand && models.length === 0) {
    return <WaitingFor>Choose a model first. You will say how many people will use it, and how often.</WaitingFor>;
  }

  return (
    <>
      <p className="text-200 leading-300 text-muted-foreground">
        How many people will ask questions, and how many questions will each ask in a day? These are your estimates, and the forecast follows them as you type.
      </p>
      {byHand
        ? workloads.map((workload) => (
            <UsageFields key={workload.id} title={workload.name} showTitle={workloads.length > 1} workload={workload} onChange={onChange} />
          ))
        : models.map((model) => {
            const workload = workloads.find((w) => w.id === modelWorkloadId(model.id));
            return workload ? <UsageFields key={model.id} title={model.name} showTitle workload={workload} onChange={onChange} /> : null;
          })}
      <UsageWindow usage={usage} onChange={onUsageChange} />
    </>
  );
}
