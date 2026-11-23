import { tokenCuSeconds } from './profiles';
import type { CostProfile, ParametricProfile } from './types';

export type PresetId = 'light' | 'typical' | 'heavy';

/** The four numbers that define a starter cost per question. */
export type ProfileValues = Pick<
  ParametricProfile,
  'queriesPerQuestion' | 'daxCuMedian' | 'daxCuP95' | 'agentCuSeconds'
>;

export interface Preset {
  id: PresetId;
  label: string;
  /** What kind of question the preset stands for, in plain words. */
  description: string;
  values: ProfileValues;
  /** The LLM usage the data agent cost was derived from, shown on the Method tab. */
  tokens: { input: number; cachedSharePct: number; output: number };
}

function preset(
  id: PresetId,
  label: string,
  description: string,
  queriesPerQuestion: number,
  daxCuMedian: number,
  daxCuP95: number,
  tokens: Preset['tokens']
): Preset {
  return {
    id,
    label,
    description,
    tokens,
    values: {
      queriesPerQuestion,
      daxCuMedian,
      daxCuP95,
      agentCuSeconds: tokenCuSeconds(tokens.input, tokens.cachedSharePct / 100, tokens.output),
    },
  };
}

/**
 * The placeholder values of the preview the planner shows before anything is chosen, and what `matchPreset` tells a
 * placeholder by. They are not Microsoft figures and never stand for a measurement: a cost that is still one of them
 * counts as nobody having given it, and no recommendation rests on it.
 *
 * The data agent tokens are of the size real agents use, not of the question alone: besides it, the agent reads
 * its instructions, the model's schema, example queries and the conversation (Microsoft's own example of 2,000
 * input and 500 output tokens, 400 CU seconds, is an illustration). Typical is set to what the data agents of one
 * capacity cost when this was measured on 2026-11-15: 294 requests from 6 agents averaged 3,504 CU seconds
 * (median 2,815, from 95 to 29,559).
 */
export const PRESETS: readonly Preset[] = [
  preset('light', 'Light', 'Simple lookups on a small model, such as a total for one month.', 2, 1, 10, {
    input: 20_000,
    cachedSharePct: 50,
    output: 1_000,
  }),
  preset('typical', 'Typical', 'A few filters and a breakdown on a mid-size model.', 3, 2, 30, {
    input: 50_000,
    cachedSharePct: 50,
    output: 2_000,
  }),
  preset('heavy', 'Heavy', 'Multi-step analysis on a large or complex model.', 5, 5, 100, {
    input: 110_000,
    cachedSharePct: 50,
    output: 5_000,
  }),
];

export const DEFAULT_PRESET: PresetId = 'typical';

export function getPreset(id: PresetId): Preset {
  return PRESETS.find((p) => p.id === id) ?? PRESETS[1];
}

const SAME = 1e-6;

/** The preset whose four numbers equal the given ones, or null once they have been edited. */
export function matchPreset(values: ProfileValues): PresetId | null {
  const found = PRESETS.find(
    (p) =>
      Math.abs(p.values.queriesPerQuestion - values.queriesPerQuestion) < SAME &&
      Math.abs(p.values.daxCuMedian - values.daxCuMedian) < SAME &&
      Math.abs(p.values.daxCuP95 - values.daxCuP95) < SAME &&
      Math.abs(p.values.agentCuSeconds - values.agentCuSeconds) < SAME
  );
  return found?.id ?? null;
}

export const CUSTOM_NAME = 'Custom questions';

/** The name of a cost profile that nobody measured or typed. */
export const UNMEASURED_NAME = 'Not measured yet';

export function presetName(id: PresetId): string {
  return `${getPreset(id).label} questions`;
}

/** Names the planner chose itself, as opposed to ones the user typed (the starter ones are the names plans saved earlier carry). */
function isAutoName(name: string): boolean {
  return (
    name === CUSTOM_NAME ||
    name === UNMEASURED_NAME ||
    name === 'Starter assumptions' ||
    name === 'Starter assumptions copy' ||
    PRESETS.some((p) => name === presetName(p.id))
  );
}

/** Applies edits to a starter profile and keeps an automatic name in step with its values. */
export function applyValues(
  profile: ParametricProfile,
  change: Partial<ProfileValues>
): ParametricProfile {
  const next: ParametricProfile = { ...profile, ...change };
  next.daxCuP95 = Math.max(next.daxCuP95, next.daxCuMedian);
  if (isAutoName(profile.name)) {
    const id = matchPreset(next);
    next.name = id ? presetName(id) : CUSTOM_NAME;
  }
  return next;
}

/** Short state of the cost profiles, for a section header. */
export function profilesSummary(profiles: CostProfile[]): string {
  if (profiles.length === 0) return 'none';
  const measured = profiles.filter((p) => p.kind === 'empirical').length;
  if (measured === profiles.length) return 'measured';
  if (measured > 0) return 'partly measured';
  const only = profiles[0];
  if (profiles.length === 1 && only.kind === 'parametric') {
    const id = matchPreset(only);
    return id ? getPreset(id).label.toLowerCase() : 'custom';
  }
  return `${profiles.length} starter sets`;
}
