import { clsx } from 'clsx';
import { useId, useMemo, useState } from 'react';

import { InfoTip } from '@/components/Explain';
import { Button, Segmented } from '@/components/ui';
import { useDataSource } from '@/hooks/source.context';
import {
  THIN_DAYS,
  WEEKDAY_SHORT,
  busiestDay,
  calendarOf,
  dateLabel,
  daysOfRule,
  monthDay,
  sameDates,
  sourceName,
  type BaselineSourceId,
  type DayChoice,
  type DayRule,
  type LoadProfile,
  type ReadDay,
  type Weekday,
} from '@/lib/advisor/baseline';
import { explainDays } from '@/lib/explain/capacity';
import { formatHour, formatPct } from '@/lib/planner/format';

/** Monday first, as a calendar shows them. */
const COLUMNS: readonly Weekday[] = [1, 2, 3, 4, 5, 6, 0];

const RULES: { rule: DayRule; label: string }[] = [
  { rule: 'working', label: 'Working days' },
  { rule: 'weekend', label: 'Weekend' },
  { rule: 'every', label: 'Every day' },
];

const MODES = [
  { value: 'one', label: 'One day' },
  { value: 'average', label: 'Several days' },
] as const;

const PRESET_CLASS = 'aria-pressed:bg-accent aria-pressed:text-accent-foreground';

/** What a pointer resting on a day says, and what a screen reader reads. */
function dayTitle(day: ReadDay, sku: string, source: BaselineSourceId): string {
  const name = dateLabel(day.date);
  if (!day.whole) {
    const read = day.fromHour > 0 ? `from ${formatHour(day.fromHour)}` : `until ${formatHour(day.toHour)}`;
    return `${name}: read ${read} only, so it cannot be chosen as a whole day.`;
  }
  if (day.peakPct === 0) return `${name}: no use was read, because the capacity was paused or ${sourceName(source)} has no data for it. Picked with other days it adds nothing to their averages; picked alone it shows as no use.`;
  return `${name}: its busiest hour reached ${formatPct(day.peakPct)} of ${sku}, at ${formatHour(day.peakHour)}. On average ${formatPct(day.avgPct)}.`;
}

function DayCell({
  day,
  checked,
  radioName,
  showMonth,
  sku,
  onPick,
}: {
  day: ReadDay;
  checked: boolean;
  /** Set when exactly one day can be chosen: the days are then radios of one group. */
  radioName: string | undefined;
  showMonth: boolean;
  sku: string;
  onPick: () => void;
}) {
  const { day: dayOfMonth, month } = monthDay(day.date);
  const source = useDataSource();
  return (
    <label title={dayTitle(day, sku, source)} className={clsx('block min-w-0', day.whole ? 'cursor-pointer' : 'cursor-not-allowed')}>
      <input
        type={radioName ? 'radio' : 'checkbox'}
        name={radioName}
        checked={checked}
        disabled={!day.whole}
        onChange={onPick}
        aria-label={day.whole ? `${dateLabel(day.date)}, busiest hour ${formatPct(day.peakPct)}` : `${dateLabel(day.date)}, partly read`}
        className="peer sr-only"
      />
      <span
        className={clsx(
          'flex h-full flex-col items-center justify-center rounded-md border px-100 py-100 text-center text-muted-foreground transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-sm peer-checked:ring-1 peer-checked:ring-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-1 peer-focus-visible:outline-ring',
          // A day that was only partly read cannot be picked: a dashed edge says so, and its text keeps the contrast a reader needs.
          day.whole ? 'border-transparent hover:text-foreground' : 'border-dashed border-border'
        )}
      >
        <span className="text-300 leading-300 font-medium">
          {dayOfMonth}
          {showMonth ? <span className="ml-100 text-200 font-normal">{month}</span> : null}
        </span>
        <span className={clsx('tabular text-200 leading-200', day.whole && day.peakPct >= 100 && 'font-medium text-capacity')}>
          {day.whole ? formatPct(day.peakPct) : '–'}
        </span>
      </span>
    </label>
  );
}

/**
 * Which days of the history the existing load is made from, chosen from the calendar of the days the reading
 * holds: one day as it was, or the average of several. Each day shows its busiest hour, so the busy days and the
 * quiet weekends can be seen before choosing. Only a whole day can be chosen, so no hour is missing from the load.
 */
export function DayPicker({
  days,
  choice,
  profile,
  windowDays,
  sku,
  onChange,
}: {
  /** Every day the reading touches, oldest first. */
  days: readonly ReadDay[];
  choice: DayChoice;
  /** What the choice comes to for this reading. */
  profile: LoadProfile;
  /** Days the reading covers. */
  windowDays: number;
  sku: string;
  onChange: (choice: DayChoice) => void;
}) {
  const legendId = useId();
  const radioName = useId();
  // Set when the admin tries to take away the last day, which stays: said once, until the next change.
  const [kept, setKept] = useState(false);
  const weeks = useMemo(() => calendarOf(days), [days]);
  const one = choice.mode === 'one';
  const selected = profile.dates;
  const busiest = busiestDay(days);
  const firstDate = weeks.flat().find((day) => day !== null)?.date;

  const change = (next: DayChoice) => {
    setKept(false);
    onChange(next);
  };
  const pick = (day: ReadDay) => {
    if (one) {
      change({ ...choice, one: day.date });
      return;
    }
    const next = selected.includes(day.date) ? selected.filter((date) => date !== day.date) : [...selected, day.date].sort();
    // A load made from no day at all is no load: the last day stays.
    if (next.length > 0) change({ ...choice, average: next });
    else setKept(true);
  };

  const shown = days.find((day) => day.date === profile.dates[0]);
  const paused =
    profile.days > 1 && profile.pausedHours > 0
      ? ` The capacity did not run ${profile.pausedHours} of these ${profile.hoursOfDays} hours (it was paused): they are left out of the averages, not counted as no use.`
      : '';
  const caption =
    profile.days === 1 && shown
      ? `${profile.label}, hour by hour as it was. Its busiest hour reached ${formatPct(shown.peakPct)} of ${sku} at ${formatHour(shown.peakHour)}.`
      : `Each hour is the average of ${profile.label}. The busy-day line is their 95th percentile (P95).${
          profile.days < THIN_DAYS ? ' Few days: the busy-day line is hardly more than the busiest of them.' : ''
        }${paused}`;

  return (
    // The group is named by the legend's words alone, not by the explanation beside them.
    <fieldset aria-labelledby={legendId} data-explains="" className="min-w-0">
      <legend className="mb-100 text-200 leading-200 font-medium text-foreground">
        <span id={legendId}>Days of the history</span>{' '}
        <InfoTip
          tip={explainDays({
            days: profile.days,
            selection: { label: profile.label, windowDays },
            sku,
            paused: profile.days > 1 ? { hours: profile.pausedHours, of: profile.hoursOfDays } : undefined,
          })}
        />
      </legend>

      <div className="flex flex-col gap-200">
        <div className="flex flex-wrap items-center gap-x-300 gap-y-200">
          <Segmented legend="How many days" hideLegend value={choice.mode} onChange={(mode) => change({ ...choice, mode })} options={[...MODES]} />
          <div className="flex flex-wrap gap-100">
            {one ? (
              <Button
                size="sm"
                variant="ghost"
                className={PRESET_CLASS}
                disabled={busiest === null}
                aria-pressed={busiest !== null && selected.length === 1 && selected[0] === busiest.date}
                onClick={() => change({ ...choice, one: null })}
              >
                Busiest day
              </Button>
            ) : (
              RULES.map(({ rule, label }) => {
                const dates = daysOfRule(days, rule).map((day) => day.date);
                return (
                  <Button
                    key={rule}
                    size="sm"
                    variant="ghost"
                    className={PRESET_CLASS}
                    disabled={dates.length === 0}
                    aria-pressed={sameDates(selected, dates)}
                    onClick={() => change({ ...choice, average: rule })}
                  >
                    {label}
                  </Button>
                );
              })
            )}
          </div>
        </div>

        <div className="w-full max-w-md rounded-lg border border-input bg-muted p-100">
          <div aria-hidden="true" className="grid grid-cols-7 gap-100 pb-100">
            {COLUMNS.map((weekday) => (
              <span key={weekday} className="text-center text-200 leading-200 font-medium text-muted-foreground">
                {WEEKDAY_SHORT[weekday]}
              </span>
            ))}
          </div>
          <div className="flex flex-col gap-100">
            {weeks.map((week) => (
              <div key={week.find((day) => day !== null)?.date} className="grid grid-cols-7 gap-100">
                {week.map((day, column) =>
                  day ? (
                    <DayCell
                      key={day.date}
                      day={day}
                      checked={selected.includes(day.date)}
                      radioName={one ? radioName : undefined}
                      showMonth={day.date === firstDate || day.date.endsWith('-01')}
                      sku={sku}
                      onPick={() => pick(day)}
                    />
                  ) : (
                    <span key={COLUMNS[column]} aria-hidden="true" />
                  )
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      <p aria-live="polite" className="mt-200 text-200 leading-300 text-muted-foreground">
        {caption}
        {kept ? ' At least one day stays picked.' : ''}
      </p>
    </fieldset>
  );
}
