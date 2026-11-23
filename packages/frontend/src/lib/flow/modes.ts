import type { BaselineMode } from '@/lib/advisor/baseline';

/** Which day of the capacity's load the plan is built on. */
export const MODE_OPTIONS: { value: BaselineMode; label: string }[] = [
  { value: 'busy', label: 'Busy day (P95, recommended)' },
  { value: 'typical', label: 'Typical day (average)' },
];

export const MODE_HINT: Record<BaselineMode, string> = {
  busy: 'Each hour takes the 95th percentile across the days: 1 day in 20 is busier. A cautious plan.',
  typical: 'Each hour takes the average across the days. Some days will be busier than this.',
};
