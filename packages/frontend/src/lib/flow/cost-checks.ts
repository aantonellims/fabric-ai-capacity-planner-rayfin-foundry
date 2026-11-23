import type { CostProfile, EmpiricalProfile } from '@/lib/planner/types';

import type { DaxEvidence } from './confidence';
import { MIN_QUERIES } from './history';

/**
 * Two honest readings of where the cost of a query comes from, for the admin who has to choose a margin on the AI's
 * CU-seconds: what the margin can cover given the measurement behind the cost, and, when two measurements of the same
 * model exist, how far apart they are.
 */

export interface CostNote {
  /** `caution` is something the admin should weigh; `ok` says the measurement is covered. */
  tone: 'ok' | 'caution';
  text: string;
}

const figure = (value: number) => (value < 10 ? value.toFixed(1) : String(Math.round(value)));
/** CU-seconds of a query: two decimals under 1, since a cheap query is the usual case. */
const cuSeconds = (value: number) => (value < 1 ? value.toFixed(2) : figure(value));

/**
 * What a margin of `marginPct` covers, from the evidence behind the cost of a query.
 * - Measured with test queries or the admin's own questions: how many standard errors of the average the margin is. Two
 *   standard errors cover the noise of the measurement, as the averages checked on live models did about nine times in ten.
 * - Read from the history: the margin does not reach what the history cannot know. It counts every kind of traffic on the
 *   model, and in live tests the average of AI-style questions was up to about three times its own, either way.
 * - Anything else (a pilot, a typed number, no cost yet): nothing to say.
 */
export function marginNote(dax: DaxEvidence, marginPct: number): CostNote | null {
  if (dax.kind === 'probes') {
    const precision = dax.quality?.precisionPct;
    if (precision === null || precision === undefined || precision <= 0) return null;
    const stated = `Your measurement is good to about ${figure(precision)}% (one standard error).`;
    if (marginPct >= 2 * precision) {
      return { tone: 'ok', text: `${stated} A margin of ${marginPct}% covers ${figure(marginPct / precision)} of them: enough for the noise of the measurement.` };
    }
    const need = Math.ceil(2 * precision);
    return {
      tone: 'caution',
      text:
        marginPct === 0
          ? `${stated} With no margin that noise is not covered; ${need}% would cover it (twice that).`
          : `${stated} A margin of ${marginPct}% covers only ${figure(marginPct / precision)} of them; ${need}% would cover the noise of the measurement (twice that).`,
    };
  }
  if (dax.kind === 'history' || dax.kind === 'models') {
    return {
      tone: 'caution',
      text: 'The cost comes from the history, which counts every kind of traffic on the model, not what an AI agent will ask. In live tests the cost of AI-style questions differed from it by up to about three times, either way. A margin does not cover that; measuring your own questions narrows it.',
    };
  }
  return null;
}

/**
 * The check for a plan: the admin's own questions (the plan's measured profile) against the history of its one model.
 * Several models are not compared, since a pilot's questions are not tied to one of them.
 */
export function crossCheckOfPlan(input: { profiles: CostProfile[]; models: number; history: { mean: number | null; queries: number } | undefined }): CostNote | null {
  if (input.models !== 1) return null;
  const own = input.profiles.find((profile): profile is EmpiricalProfile => profile.kind === 'empirical');
  if (!own) return null;
  const ownQueries = own.samples.reduce((total, sample) => total + sample.queries, 0);
  const ownMean = ownQueries > 0 ? own.samples.reduce((total, sample) => total + sample.daxCuSeconds, 0) / ownQueries : null;
  return crossCheck({ historyMean: input.history?.mean ?? null, historyQueries: input.history?.queries ?? 0, ownMean, ownQueries });
}

/** Two averages of the same model count as agreeing when neither is more than this many times the other. */
export const AGREE_WITHIN = 1.5;

/** How many queries the history needs before its average is worth comparing with. */
const MIN_HISTORY_QUERIES = MIN_QUERIES;

/**
 * The average cost of a query measured on the admin's own questions against what the model's history says, when both
 * exist. The history counts every kind of traffic, so it is not the truth: the gap says how far apart two measurements
 * of the same model can be, which is what a margin is for.
 */
export function crossCheck(input: { historyMean: number | null; historyQueries: number; ownMean: number | null; ownQueries: number }): CostNote | null {
  const { historyMean, historyQueries, ownMean, ownQueries } = input;
  if (historyMean === null || ownMean === null || historyMean <= 0 || ownMean <= 0) return null;
  if (historyQueries < MIN_HISTORY_QUERIES || ownQueries <= 0) return null;
  const ratio = ownMean / historyMean;
  const both = `Your questions cost ${cuSeconds(ownMean)} CU-seconds a query on average and the model’s history ${cuSeconds(historyMean)}`;
  if (ratio <= AGREE_WITHIN && ratio >= 1 / AGREE_WITHIN) {
    return { tone: 'ok', text: `${both}: the two measurements agree within ${AGREE_WITHIN} times.` };
  }
  const gap = ratio > 1 ? `${figure(ratio)} times higher` : `${figure(1 / ratio)} times lower`;
  return {
    tone: 'caution',
    text: `${both}: yours is ${gap}. The history counts every kind of traffic on the model, not what your users will ask, so the plan uses your questions. A gap this size is the uncertainty to keep in mind: a larger margin allows for it.`,
  };
}
