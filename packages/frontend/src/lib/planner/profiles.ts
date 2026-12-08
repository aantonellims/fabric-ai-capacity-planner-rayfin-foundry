import { agentSamplesOf } from './agent-basis';
import { rlsFactor } from './dax-cost';
import { TOKEN_CU_SECONDS_PER_1K } from './constants';
import { Sampler, sigmaFromMedianP95 } from './rng';
import type { CostProfile, ParametricProfile } from './types';

export interface QuestionDraw {
  queries: number;
  daxCu: number;
  aiCu: number;
}

export interface CompiledProfile {
  /** Draws the queries and DAX CU of one question (and the agent CU for measured profiles). */
  draw: (sampler: Sampler, out: QuestionDraw) => void;
  /**
   * The parametric agent cost only feeds the flat 24-hour background load, so its daily
   * total is drawn once from a normal approximation instead of question by question. A plan made from measured
   * questions draws them one by one instead, so what the dear ones cost is in the day's total.
   */
  dailyTokens: { mean: number; sd: number } | null;
}

/** Relative spread of the agent cost of one question around its mean. */
const AGENT_COST_CV = 0.4;

/** The four numbers of a cost per question that someone can set: the admin, a measurement, or the advisor with the admin's approval. */
export type ProfileValues = Pick<ParametricProfile, 'queriesPerQuestion' | 'daxCuMedian' | 'daxCuP95' | 'agentCuSeconds'>;

/** What a profile is called when nothing has set its cost yet. */
export const UNMEASURED_NAME = 'Not measured yet';

/** What a profile is called once its numbers were set by hand or by the advisor. */
export const CUSTOM_NAME = 'Custom questions';

/** Names the planner chose itself, as opposed to ones the user typed (the starter ones are the names plans saved earlier carry). */
function isAutoName(name: string): boolean {
  return name === CUSTOM_NAME || name === UNMEASURED_NAME || name === 'Starter assumptions' || name === 'Starter assumptions copy';
}

/**
 * Applies edits to a profile and keeps an automatic name in step with it: a profile whose numbers were set is no longer "not measured yet".
 * A new figure for the agent's cost is somebody's own number, not the measurement the profile held: the measurement goes.
 */
export function applyValues(profile: ParametricProfile, change: Partial<ProfileValues>): ParametricProfile {
  const next: ParametricProfile = { ...profile, ...change };
  next.daxCuP95 = Math.max(next.daxCuP95, next.daxCuMedian);
  if (change.agentCuSeconds !== undefined && Math.abs(change.agentCuSeconds - profile.agentCuSeconds) > 1e-9) {
    delete next.agentBasis;
    delete next.agentSamples;
  }
  if (isAutoName(profile.name)) next.name = CUSTOM_NAME;
  return next;
}

export function tokenCuSeconds(
  inputTokens: number,
  cachedShare: number,
  outputTokens: number
): number {
  const cached = inputTokens * cachedShare;
  const uncached = inputTokens - cached;
  return (
    (uncached * TOKEN_CU_SECONDS_PER_1K.input +
      cached * TOKEN_CU_SECONDS_PER_1K.cachedInput +
      outputTokens * TOKEN_CU_SECONDS_PER_1K.output) /
    1000
  );
}

export interface ProfileOptions {
  countDax: boolean;
  countTokens: boolean;
}

/** Cumulative Poisson probabilities, so a draw needs a single uniform number. */
function poissonTable(lambda: number): Float64Array {
  const terms = Math.min(60, Math.max(8, Math.ceil(lambda * 4 + 12)));
  const table = new Float64Array(terms);
  let probability = Math.exp(-lambda);
  let cumulative = 0;
  for (let k = 0; k < terms; k += 1) {
    cumulative += probability;
    table[k] = cumulative;
    probability *= lambda / (k + 1);
  }
  table[terms - 1] = 1;
  return table;
}

/** Builds a fast per-question sampler for a profile. */
export function compileProfile(
  profile: CostProfile,
  options: ProfileOptions
): CompiledProfile {
  if (profile.kind === 'empirical') {
    const { samples } = profile;
    const n = samples.length;
    const { countDax, countTokens } = options;
    return {
      dailyTokens: null,
      draw: (sampler, out) => {
        if (n === 0) {
          out.queries = 0;
          out.daxCu = 0;
          out.aiCu = 0;
          return;
        }
        const sample = samples[Math.floor(sampler.uniform() * n)];
        out.queries = sample.queries;
        out.daxCu = countDax ? sample.daxCuSeconds : 0;
        out.aiCu = countTokens ? sample.aiCuSeconds : 0;
      },
    };
  }

  const sigma = sigmaFromMedianP95(Math.max(profile.daxCuMedian, 0), profile.daxCuP95);
  // Row-level security makes every query dearer by the same share: the spread stays, the median moves.
  const median = Math.max(profile.daxCuMedian, 0) * rlsFactor(profile.rlsExtraPct);
  const extraQueries = Math.max(0, profile.queriesPerQuestion - 1);
  const table = poissonTable(extraQueries);
  const { countDax } = options;

  const agent = Math.max(profile.agentCuSeconds, 0);
  const measured = options.countTokens ? agentSamplesOf(profile) : null;

  return {
    dailyTokens: options.countTokens && measured === null ? { mean: agent, sd: AGENT_COST_CV * agent } : null,
    draw: (sampler, out) => {
      const u = sampler.uniform();
      let extra = 0;
      while (extra < table.length - 1 && u > table[extra]) extra += 1;
      const queries = 1 + extra;
      out.queries = queries;
      if (countDax) {
        let sum = 0;
        for (let i = 0; i < queries; i += 1) sum += sampler.lognormal(median, sigma);
        out.daxCu = sum;
      } else {
        out.daxCu = 0;
      }
      out.aiCu = measured === null ? 0 : measured[Math.floor(sampler.uniform() * measured.length)];
    },
  };
}

export interface ExpectedQuestionCost {
  queries: number;
  daxCu: number;
  aiCu: number;
}

/** Expected cost of one question, used for summaries and sanity checks. */
export function expectedQuestionCost(
  profile: CostProfile,
  options: ProfileOptions
): ExpectedQuestionCost {
  if (profile.kind === 'empirical') {
    const n = profile.samples.length || 1;
    let queries = 0;
    let dax = 0;
    let ai = 0;
    for (const sample of profile.samples) {
      queries += sample.queries;
      dax += sample.daxCuSeconds;
      ai += sample.aiCuSeconds;
    }
    return {
      queries: queries / n,
      daxCu: options.countDax ? dax / n : 0,
      aiCu: options.countTokens ? ai / n : 0,
    };
  }
  const sigma = sigmaFromMedianP95(profile.daxCuMedian, profile.daxCuP95);
  const queries = Math.max(1, profile.queriesPerQuestion);
  return {
    queries,
    daxCu: options.countDax
      ? queries * Math.max(profile.daxCuMedian, 0) * rlsFactor(profile.rlsExtraPct) * Math.exp((sigma * sigma) / 2)
      : 0,
    aiCu: options.countTokens ? Math.max(profile.agentCuSeconds, 0) : 0,
  };
}
