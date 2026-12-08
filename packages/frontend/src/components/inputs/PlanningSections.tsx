import { NumberField, SelectField } from '@/components/ui';
import { explainPolicyField, explainUsageField } from '@/lib/explain/usage';
import type { CostNote } from '@/lib/flow/cost-checks';
import { peakNoisePts } from '@/lib/planner/constants';
import { formatHour } from '@/lib/planner/format';
import { peakHourApplies } from '@/lib/planner/simulate';
import type { Baseline, Policy, UsagePattern } from '@/lib/planner/types';

/**
 * Said when the peak hour is outside the hours people ask in: the forecast then spreads the sessions evenly, so the peak
 * hour and its share do nothing. Null when they are used.
 */
function peakHourNotice(usage: UsagePattern, where: 'hours' | 'peak'): string | null {
  if (peakHourApplies(usage)) return null;
  const peak = formatHour(usage.peakHour);
  return where === 'hours'
    ? `The peak hour of questions (${peak}, set in Fine-tune) is outside these hours, so the sessions are spread evenly across them.`
    : `${peak} is outside the hours people ask in (step 3), so the sessions are spread evenly and this hour and its share are not used.`;
}

/**
 * Step 3's second part: the hours people ask in. They are not an expert setting: step 2 reads the capacity's busy hours
 * against them ("people will ask from 08:00 to 18:00, when the capacity is already at its busiest"), so they sit with the
 * other things the admin knows about the usage. The defaults suit a normal working day.
 */
export function UsageWindow({
  usage,
  onChange,
}: {
  usage: UsagePattern;
  onChange: (usage: UsagePattern) => void;
}) {
  const set = (change: Partial<UsagePattern>) => onChange({ ...usage, ...change });
  const notice = peakHourNotice(usage, 'hours');
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-200 rounded-lg border border-border p-300">
      <legend className="px-100 text-300 leading-300 font-medium text-foreground">When will they ask?</legend>
      <div className="grid grid-cols-2 gap-300">
        <NumberField
          label="First hour"
          hint="0 to 23."
          integer
          min={0}
          max={23}
          value={usage.startHour}
          onChange={(startHour) => set({ startHour })}
          info={explainUsageField('startHour', usage.startHour)}
        />
        <NumberField
          label="Last hour"
          hint="Up to 24."
          integer
          min={0}
          max={24}
          value={usage.endHour}
          onChange={(endHour) => set({ endHour })}
          info={explainUsageField('endHour', usage.endHour)}
        />
      </div>
      <p className="text-200 leading-300 text-muted-foreground">
        The hours in which questions start, on the same clock as the load of step 2. The defaults suit a normal working day.
      </p>
      {notice ? (
        <p role="note" className="text-200 leading-300 text-warning">
          {notice}
        </p>
      ) : null}
    </fieldset>
  );
}

/** How the questions come in, within the hours of step 3: the shape of the burst. Expert settings, with defaults for a normal working day. */
export function UsageSection({
  usage,
  onChange,
}: {
  usage: UsagePattern;
  onChange: (usage: UsagePattern) => void;
}) {
  const set = (change: Partial<UsagePattern>) => onChange({ ...usage, ...change });
  const notice = peakHourNotice(usage, 'peak');
  return (
    <div className="flex flex-col gap-300">
      <p className="text-200 leading-200 text-muted-foreground">
        Questions come in bursts, and the busiest minutes decide the size. These numbers shape the burst, inside the hours of
        step 3. The defaults suit a normal working day.
      </p>
      <div className="grid grid-cols-2 gap-300">
        <NumberField
          label="Peak hour of questions"
          hint="Not the capacity’s busiest hour."
          integer
          min={0}
          max={23}
          value={usage.peakHour}
          onChange={(peakHour) => set({ peakHour })}
          info={explainUsageField('peakHour', usage.peakHour)}
        />
        <NumberField
          label="Share of sessions in the peak hour"
          hint="Of the day's sessions."
          unit="%"
          min={1}
          max={90}
          value={usage.peakSharePct}
          onChange={(peakSharePct) => set({ peakSharePct })}
          info={explainUsageField('peakSharePct', usage.peakSharePct)}
        />
        <NumberField
          label="Questions per session"
          hint="Asked in a row."
          min={1}
          max={50}
          value={usage.questionsPerSession}
          onChange={(questionsPerSession) => set({ questionsPerSession })}
          info={explainUsageField('questionsPerSession', usage.questionsPerSession)}
        />
        <NumberField
          label="Time between questions"
          unit="s"
          min={1}
          max={3600}
          value={usage.thinkTimeSeconds}
          onChange={(thinkTimeSeconds) => set({ thinkTimeSeconds })}
          info={explainUsageField('thinkTimeSeconds', usage.thinkTimeSeconds)}
        />
        <NumberField
          label="Day-to-day variation"
          hint="Of total volume."
          unit="%"
          min={0}
          max={100}
          value={usage.dailyVolumeCvPct}
          onChange={(dailyVolumeCvPct) => set({ dailyVolumeCvPct })}
          info={explainUsageField('dailyVolumeCvPct', usage.dailyVolumeCvPct)}
        />
      </div>
      {notice ? (
        <p role="note" className="text-200 leading-300 text-warning">
          {notice}
        </p>
      ) : null}
    </div>
  );
}

/** How much busier the existing load of the capacity gets, on top of what was read. */
export function GrowthSection({
  baseline,
  onChange,
}: {
  baseline: Baseline;
  onChange: (baseline: Baseline) => void;
}) {
  return (
    <NumberField
      label="Growth of the existing load"
      hint="How much busier the capacity gets on its own, on top of what was read. 0 keeps it as it is."
      unit="%"
      min={-90}
      max={1000}
      value={baseline.growthPct}
      onChange={(growthPct) => onChange({ ...baseline, growthPct })}
      info={explainPolicyField('growthPct', baseline.growthPct)}
    />
  );
}

const PERCENTILES = [
  { value: 0.9, label: 'P90 · 1 busy day in 10' },
  { value: 0.95, label: 'P95 · 1 busy day in 20' },
  { value: 0.99, label: 'P99 · 1 busy day in 100' },
];

/** One choice of the forecast precision: the error it states is the one the engine works with (`peakNoisePts`). */
const precision = (name: string, runs: number) => {
  const points = Math.round(peakNoisePts(runs));
  return { value: runs, label: `${name} · ${runs} days · about ±${points} ${points === 1 ? 'pt' : 'pts'}` };
};

const PRECISION = [precision('Fast', 40), precision('Standard', 100), precision('Precise', 300)];

/** How the capacity is sized from the simulated days: how full it may get, which busy day of the AI to plan for, how many days to simulate. */
export function PolicySection({
  policy,
  onChange,
}: {
  policy: Policy;
  onChange: (policy: Policy) => void;
}) {
  const nearest = (value: number, options: { value: number }[]) =>
    options.reduce((best, o) => (Math.abs(o.value - value) < Math.abs(best.value - value) ? o : best)).value;

  return (
    <div className="flex flex-col gap-300">
      <NumberField
        label="Peak utilization ceiling"
        hint={`How full the capacity may get at the planning peak, whatever runs on it. ${policy.ceilingPct}% keeps ${Number((100 - policy.ceilingPct).toFixed(1))}% free.`}
        unit="%"
        min={30}
        max={100}
        value={policy.ceilingPct}
        onChange={(ceilingPct) => onChange({ ...policy, ceilingPct })}
        info={explainPolicyField('ceilingPct', policy.ceilingPct)}
      />
      <SelectField
        label="Busy day of the AI traffic"
        hint="Which of the simulated days of AI questions the size is planned for. The existing load has its own choice in step 2."
        value={nearest(policy.percentile, PERCENTILES)}
        onChange={(percentile) => onChange({ ...policy, percentile })}
        options={PERCENTILES}
        info={explainPolicyField('percentile', nearest(policy.percentile, PERCENTILES))}
      />
      <SelectField
        label="Forecast precision"
        hint="Run-to-run noise of the planning peak (one standard deviation). Uncertainty in your inputs is larger, see What moves the peak."
        value={nearest(policy.runs, PRECISION)}
        onChange={(runs) => onChange({ ...policy, runs })}
        options={PRECISION}
        info={explainPolicyField('runs', nearest(policy.runs, PRECISION))}
      />
    </div>
  );
}

/** The margin on the AI's CU-seconds. It sits in step 4, next to the cost it pads, with what it can cover given where the cost came from. */
export function MarginSection({
  marginPct,
  onChange,
  note = null,
}: {
  marginPct: number;
  onChange: (marginPct: number) => void;
  note?: CostNote | null;
}) {
  return (
    <div className="flex flex-col gap-200 border-t border-border pt-300">
      <NumberField
        label="Margin on the AI’s CU-seconds"
        hint="Added to every question, DAX and data agent, for what the cost above does not know. 0 trusts the cost as it is. It makes the capacity safer; it does not make the cost more accurate."
        unit="%"
        integer
        min={0}
        max={200}
        value={marginPct}
        onChange={onChange}
        info={explainPolicyField('aiMarginPct', marginPct)}
      />
      {note ? <p className={note.tone === 'caution' ? 'text-200 leading-300 text-foreground' : 'text-200 leading-300 text-muted-foreground'}>{note.text}</p> : null}
    </div>
  );
}
