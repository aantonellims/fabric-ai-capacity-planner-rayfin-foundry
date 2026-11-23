/**
 * What the admin asks of a run of test queries: how many, and how heavy. Step 4 holds these two choices; the plan the
 * advisor proposes is built to match them, and the app, not the advisor, decides what fits.
 */
import { COMPLEXITIES, MAX_TEST_QUERIES, type Complexity, type ComplexityMix } from './contracts';

export const MIN_TEST_QUERIES = 6;
export { MAX_TEST_QUERIES };
export const DEFAULT_TEST_QUERIES = 24;

export type MixPresetId = 'balanced' | 'mostly-simple' | 'mostly-complex' | 'only-complex' | 'custom';

export interface MixPreset {
  id: Exclude<MixPresetId, 'custom'>;
  label: string;
  mix: ComplexityMix;
}

export const MIX_PRESETS: readonly MixPreset[] = [
  { id: 'balanced', label: 'Balanced', mix: { simple: 40, medium: 40, complex: 20 } },
  { id: 'mostly-simple', label: 'Mostly simple', mix: { simple: 70, medium: 25, complex: 5 } },
  { id: 'mostly-complex', label: 'Mostly complex', mix: { simple: 10, medium: 30, complex: 60 } },
  { id: 'only-complex', label: 'Only complex', mix: { simple: 0, medium: 0, complex: 100 } },
];

export interface ProbeSettings {
  /** Test queries to run in total. */
  queries: number;
  preset: MixPresetId;
  /** The shares of the custom mix, in percent. Used when the preset is `custom`. */
  custom: ComplexityMix;
}

export const DEFAULT_PROBE_SETTINGS: ProbeSettings = {
  queries: DEFAULT_TEST_QUERIES,
  preset: 'balanced',
  custom: { simple: 40, medium: 40, complex: 20 },
};

export const CLASS_LABEL: Record<Complexity, string> = { simple: 'Simple', medium: 'Medium', complex: 'Complex' };

/** A whole number of queries within the bounds; the default for anything that is not a number. */
export function clampQueries(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TEST_QUERIES;
  return Math.min(MAX_TEST_QUERIES, Math.max(MIN_TEST_QUERIES, Math.round(n)));
}

/**
 * Shares in percent that add up to exactly 100, whole numbers, the largest remainders rounded up. Null when no class
 * has a share above zero (nothing to ask for).
 */
export function normalizeMix(mix: Partial<Record<Complexity, number>>): ComplexityMix | null {
  const raw = COMPLEXITIES.map((c) => {
    const v = mix[c];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
  });
  const total = raw.reduce((sum, v) => sum + v, 0);
  if (!(total > 0)) return null;
  const exact = raw.map((v) => (v / total) * 100);
  const whole = exact.map(Math.floor);
  let left = 100 - whole.reduce((sum, v) => sum + v, 0);
  const order = exact.map((v, index) => ({ index, remainder: v - Math.floor(v) })).sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; left > 0; i = (i + 1) % order.length) {
    whole[order[i].index] += 1;
    left -= 1;
  }
  return { simple: whole[0], medium: whole[1], complex: whole[2] };
}

/** The mix the settings ask for. A custom mix with nothing in it falls back to the balanced one. */
export function mixOf(settings: ProbeSettings): ComplexityMix {
  if (settings.preset !== 'custom') {
    const preset = MIX_PRESETS.find((p) => p.id === settings.preset) ?? MIX_PRESETS[0];
    return { ...preset.mix };
  }
  return normalizeMix(settings.custom) ?? { ...MIX_PRESETS[0].mix };
}

/** "40% simple, 40% medium, 20% complex"; a class with no share is left out. */
export function mixText(mix: ComplexityMix): string {
  const parts = COMPLEXITIES.filter((c) => mix[c] > 0).map((c) => `${Math.round(mix[c])}% ${c}`);
  return parts.length > 0 ? parts.join(', ') : 'no queries';
}

export function mixLabel(settings: ProbeSettings): string {
  const mix = mixOf(settings);
  if (settings.preset === 'custom') return `Custom: ${mixText(mix)}`;
  return `${MIX_PRESETS.find((p) => p.id === settings.preset)?.label ?? 'Balanced'}: ${mixText(mix)}`;
}

/** What the admin asked for, as the plan request carries it. */
export function requestOf(settings: ProbeSettings): { targetQueries: number; complexityMix: ComplexityMix } {
  return { targetQueries: clampQueries(settings.queries), complexityMix: mixOf(settings) };
}

/** The mix of executions by complexity, in percent adding up to 100. Null when no query carries a class. */
export function achievedMix(patterns: readonly { complexity?: Complexity; executions: number }[]): ComplexityMix | null {
  if (patterns.length === 0 || patterns.some((p) => p.complexity === undefined)) return null;
  const by: Record<Complexity, number> = { simple: 0, medium: 0, complex: 0 };
  for (const p of patterns) by[p.complexity as Complexity] += p.executions;
  return normalizeMix(by);
}

/** The settings as a sentence for the advisor's message. */
export function settingsSentence(settings: ProbeSettings): string {
  const { targetQueries, complexityMix } = requestOf(settings);
  return `Run ${targetQueries} test queries with this mix of complexity: ${mixText(complexityMix)}.`;
}

/** A settings object from anything stored or typed: unknown values fall back to the defaults. */
export function sanitizeSettings(value: unknown): ProbeSettings {
  if (typeof value !== 'object' || value === null) return { ...DEFAULT_PROBE_SETTINGS, custom: { ...DEFAULT_PROBE_SETTINGS.custom } };
  const raw = value as Record<string, unknown>;
  const preset = typeof raw.preset === 'string' && (raw.preset === 'custom' || MIX_PRESETS.some((p) => p.id === raw.preset)) ? (raw.preset as MixPresetId) : DEFAULT_PROBE_SETTINGS.preset;
  const custom = typeof raw.custom === 'object' && raw.custom !== null ? (raw.custom as Record<string, unknown>) : {};
  const share = (key: Complexity) => {
    const v = Number(custom[key]);
    return Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : DEFAULT_PROBE_SETTINGS.custom[key];
  };
  return { queries: clampQueries(raw.queries), preset, custom: { simple: share('simple'), medium: share('medium'), complex: share('complex') } };
}
