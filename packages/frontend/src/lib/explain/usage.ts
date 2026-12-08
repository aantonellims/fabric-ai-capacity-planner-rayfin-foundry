/**
 * Step 3 and the fine-tune settings: figures the admin gives. They are the admin's own estimates, and the ones
 * that shape the day start from defaults the planner chose, which the explanation says while they are untouched.
 */
import { LIMITS, PEAK_NOISE_PCT_AT_100_DAYS, peakNoisePts } from '@/lib/planner/constants';
import { formatInt } from '@/lib/planner/format';
import { defaultPolicy, defaultUsage } from '@/lib/planner/scenario';

import type { Explanation } from './types';

export function explainPeople(): Explanation {
  return {
    kind: 'input',
    what: 'People using it per day',
    source: 'Your estimate. Nothing in Fabric knows how many people will ask before the agent is in use.',
    note: `Count the people who ask at least one question on a typical working day. The planner accepts up to ${formatInt(LIMITS.maxUsers)}.`,
  };
}

export function explainQuestionsPerPerson(): Explanation {
  return {
    kind: 'input',
    what: 'Questions per person per day',
    source: 'Your estimate. Nothing in Fabric knows how often people will ask before the agent is in use.',
    note: 'A pilot with real users measures it, then type the figure.',
  };
}

export function explainQuestionsPerDay(people: number, perPerson: number): Explanation {
  return {
    kind: 'calculated',
    what: 'Questions a day',
    source: 'The two estimates above.',
    how: `${formatInt(people)} people × ${perPerson} questions each = ${formatInt(people * perPerson)} questions a day. The forecast draws each simulated day around this number.`,
  };
}

export type UsageField = 'startHour' | 'endHour' | 'peakHour' | 'peakSharePct' | 'questionsPerSession' | 'thinkTimeSeconds' | 'dailyVolumeCvPct';

const USAGE_TEXT: Record<UsageField, { what: string; how: string }> = {
  startHour: { what: 'First hour', how: 'Sessions can start from this hour of the day, on the same clock as the hourly load of step 2.' },
  endHour: { what: 'Last hour', how: 'Sessions stop starting at this hour (up to 24); the questions of a session that started late can run past it.' },
  peakHour: { what: 'Peak hour of questions', how: 'The hour, among the hours people ask in, in which the share below of the day’s sessions start. It is not the busiest hour of the capacity, which step 2 reads from its load.' },
  peakSharePct: { what: 'Share of sessions in the peak hour', how: 'This share of the day’s sessions start in the peak hour; the other hours of the window share the rest equally.' },
  questionsPerSession: { what: 'Questions per session', how: 'The average number of questions a person asks in a row: each session holds 1 plus a random number around this one less.' },
  thinkTimeSeconds: { what: 'Time between questions', how: 'The average pause between two questions of a session, in seconds; each pause is drawn at random around it.' },
  dailyVolumeCvPct: { what: 'Day-to-day variation', how: 'How much the total number of questions varies from one simulated day to the next, as a share of the average (the coefficient of variation).' },
};

/** A setting that shapes the day: a default the planner chose until the admin changes it. */
export function explainUsageField(field: UsageField, value: number): Explanation {
  const fallback = defaultUsage()[field];
  const untouched = value === fallback;
  const { what, how } = USAGE_TEXT[field];
  return {
    kind: untouched ? 'assumed' : 'input',
    what,
    source: untouched
      ? `The planner’s starting assumption (${fallback}) for a normal working day, since Fabric cannot know how your people will ask. Change it to fit them.`
      : `You set it (the planner starts from ${fallback}).`,
    how,
  };
}

export type PolicyField = 'ceilingPct' | 'percentile' | 'runs' | 'growthPct' | 'aiMarginPct';

/** A setting of the plan's policy: what to keep free, which busy day to plan for, how long to simulate, growth, the margin on the AI's cost. */
export function explainPolicyField(field: PolicyField, value: number): Explanation {
  const policy = defaultPolicy();
  switch (field) {
    case 'ceilingPct':
      return {
        kind: value === policy.ceilingPct ? 'assumed' : 'input',
        what: 'Peak utilization ceiling',
        source: value === policy.ceilingPct ? `The planner’s default of ${policy.ceilingPct}%: a policy choice, not a Microsoft limit.` : 'Your policy.',
        how: `The planning day’s peak must stay at or under ${value}% of the capacity, which keeps ${Number((100 - value).toFixed(1))}% of it free for what the forecast does not foresee (100 ÷ ${value} = ${(100 / value).toFixed(2)}× the peak).`,
        note: 'It applies to the whole load, the existing one and the AI. The margin on the AI’s CU-seconds covers the AI’s cost alone.',
      };
    case 'aiMarginPct':
      return {
        kind: value === policy.aiMarginPct ? 'assumed' : 'input',
        what: 'Margin on the AI’s CU-seconds',
        source:
          value === policy.aiMarginPct
            ? `The planner’s default of ${policy.aiMarginPct}%: a judgement. The averages measured on live models while this planner was built stated a precision of 10% to 40% (one standard error, 13% in the middle), and ${policy.aiMarginPct}% is about twice a typical one.`
            : `Your choice (the planner starts from ${policy.aiMarginPct}%).`,
        how:
          value === 0
            ? 'No margin: the forecast plans with the cost as it was measured or typed.'
            : `Every CU-second of the AI, the DAX queries and the data agent, is multiplied by ${(1 + value / 100).toFixed(2)} (1 + ${value}%) before the capacity is sized, so each figure of the forecast includes it.`,
        note: 'It makes the sizing safer and does not make the estimate more accurate. In the planner’s own simulation, if the cost is off by about 1.6 times either way (an estimate that is not biased), the recommended capacity still fits about 8 times in 10 with no margin, 9 in 10 with 25% and 9.5 in 10 with 50%. It absorbs noise in a measurement, not a cost that is several times off, a bias, nor a wrong number of people or questions (What moves the peak shows those).',
      };
    case 'percentile':
      return {
        kind: 'input',
        what: 'Busy day of the AI traffic',
        source: 'Your choice of how busy a day of AI questions to plan for.',
        how: `P${Math.round(value * 100)} sizes the capacity for the simulated day of AI questions that is busier than ${Math.round(value * 100)}% of the others: 1 busy day in ${Math.round(1 / (1 - value))}.`,
        note: 'It is not the “Busy day” of step 2, which picks which day of the existing load the plan starts from.',
      };
    case 'runs': {
      const points = Math.round(peakNoisePts(value));
      return {
        kind: 'input',
        what: 'Forecast precision',
        source: 'Your choice of how many days the forecast simulates.',
        how: `${value} simulated days. The planning peak varies by about ±${points} point${points === 1 ? '' : 's'} from one run to another at this setting (one standard deviation: ${PEAK_NOISE_PCT_AT_100_DAYS}% of the AI’s own peak at 100 days and the default P95, which is 2 points for an AI that peaks at half the capacity, more for a larger one, and less with more days; the existing load adds none of it). It is larger for a small group of users, and at a higher percentile than P95 (about 1.8 times at P99). A very large scenario simulates fewer days to stay responsive.`,
        note: 'A recommendation whose peak is within twice that of your ceiling is marked borderline.',
      };
    }
    case 'growthPct':
      return {
        kind: value === 0 ? 'assumed' : 'input',
        what: 'Growth of the existing load',
        source: value === 0 ? 'No growth: the load is taken as it was read.' : 'Your assumption about how much busier the capacity gets on its own.',
        how: `Every hour of the existing load is multiplied by ${(1 + value / 100).toFixed(2)} (1 + ${value}%).`,
      };
  }
}
