/**
 * How far the admin can lean on a forecast, and why. It follows the evidence behind the three things the forecast
 * rests on that are not the admin's own estimate: the existing load of the capacity, the cost of a DAX query and,
 * when the admin counts it, the data agent's own cost per question. The users and questions per day are always an
 * estimate, so they are shown as a factor but do not move the level.
 *
 * The forecast counts the DAX queries by default. A Fabric data agent also bills its tokens to the capacity, and
 * those usually dwarf the DAX it writes, so a forecast that leaves them out says so, and is never rated higher
 * than medium: the admin may be using one.
 */
import { THIN_DAYS } from '@/lib/advisor/baseline/days';
import { DEFAULT_SOURCE, sourceName } from '@/lib/advisor/baseline/sources';
import type { BaselineSourceId } from '@/lib/advisor/baseline/types';
import { precisionSentence } from '@/lib/planner/agent-basis';
import { formatPct } from '@/lib/planner/format';

import type { CostBasis } from './history';

export type ConfidenceLevel = 'low' | 'medium' | 'high';
export type FactorState = 'good' | 'fair' | 'weak';

export interface ConfidenceFactor {
  key: 'load' | 'agent' | 'dax' | 'usage';
  label: string;
  state: FactorState;
  /** How well the evidence stands, 0 to 100: strong is 75 and over, fair 45 to 74, weak under 45. */
  score: number;
  text: string;
}

type FactorBase = Omit<ConfidenceFactor, 'score'>;

export interface Confidence {
  level: ConfidenceLevel;
  factors: ConfidenceFactor[];
  /** How strong the evidence behind the forecast is, 0 to 100, before the sizing margin is taken into account. */
  evidence: number;
  /** The one step that would raise it most. Null when there is nothing worth adding. */
  next: string | null;
  /** What to say beside the data agent's share of the added load, from where that cost comes. Null when it is firm or not counted. */
  splitNote: string | null;
  /** What it was worked out from, so what a better evidence would give can be tried. */
  input: ConfidenceInput;
}

export interface ConfidenceInput {
  load: LoadEvidence;
  agent: AgentEvidence;
  dax: DaxEvidence;
  rlsExtraPct?: number;
  /** Where the load and the costs were read from. It decides what the history can say (days or hours) and what the advice can name. */
  source?: BaselineSourceId;
  /** Whether test queries are offered: with the Capacity Metrics app, or with any source when the app is connected to the accelerator. By default, whatever the source is not FUAM. */
  testQueries?: boolean;
}

/** What the test queries that measured the cost were like: how many, how steady, how they spread over the model. */
export interface ProbeQuality {
  /** Test queries measured, and planned. */
  queries: number;
  executions: number;
  /** The standard error of the average, in percent of it. Null when too few queries were measured to tell. */
  precisionPct: number | null;
  /** How the queries spread over the model, 0 to 100. Null when the model's names were not checked. */
  coverageScore: number | null;
  /** The complexity planned was within 10 points of what the admin asked for. Null when no mix was asked for. */
  mixOk: boolean | null;
  /** The admin's own questions, when that is what was measured: how many they gave. */
  questions?: { asked: number };
}

export type LoadEvidence =
  | {
      kind: 'read';
      source: 'capacity-metrics' | 'fuam' | 'csv';
      stale: boolean;
      sparse: boolean;
      windowDays: number;
      /** The days of the reading the plan is made from, when the admin chose them: how many, and in words. */
      days?: { used: number; label: string };
      /**
       * The readings above 500% of the capacity in the days the plan uses (what a paused capacity is billed for the
       * consumption it still held), what share of those days' consumption they hold, whether that share is material,
       * and whether the baseline keeps their consumption (`kept`) or leaves them out. Absent when there are none.
       */
      spikes?: { count: number; sharePct: number; material: boolean; kept: boolean };
    }
  | { kind: 'new' }
  | { kind: 'manual' };

export type AgentEvidence =
  /** The forecast does not count the data agent's own cost. */
  | { kind: 'excluded' }
  /**
   * The cost of a billing row of the data agents this capacity already runs (other agents than the one planned) times the billing
   * rows a question leaves, as the admin said. `requests` is the billing rows (`AI Query` operations) it is the mean of.
   */
  | { kind: 'history'; requests: number; agents: number; thin: boolean }
  /** Worked out from the tokens a question uses at the published rates: a basis that understates the cost. */
  | { kind: 'tokens' }
  /** `withAgent` is false when no question of the pilot has a data agent cost. */
  | { kind: 'pilot'; questions: number; withAgent: boolean }
  /**
   * Measured: the agent's own cost per question rests on questions asked of the agent, in a file the measure script wrote
   * (`file`) or a figure typed with how many questions it is the mean of and when (`typed`). `precisionPct` is how far the mean
   * can be from another run's, in percent of it (the standard error): known from the questions of a file, not from a typed
   * figure. `ageDays` is how old the measurement is.
   */
  | { kind: 'measured'; entry: 'file' | 'typed'; questions: number; precisionPct: number | null; ageDays: number | null }
  /** Counted, and nobody measured or typed what it costs: the planner never guesses it. */
  | { kind: 'none' }
  | { kind: 'own' };

export type DaxEvidence =
  /**
   * `burst` is true when most of the queries ran together in a short spell that costs them differently from the rest,
   * and the plan holds the average, which that spell drags away. `basis` is which of the history's figures the plan
   * holds (the average when absent). `roles` is true when the model defines roles and the plan adds nothing for
   * them: the history has them only if report viewers ran its queries.
   */
  | { kind: 'history'; queries: number; thin: boolean; burst: boolean; basis?: CostBasis; roles?: boolean }
  /** Several models, each with its own evidence: how many of them were measured, and whether any is planned cautiously. */
  | { kind: 'models'; measured: number; total: number; thin: boolean; burst: boolean; roles?: boolean; cautious?: boolean }
  /** Measured with test queries; `quality` says how many, how steady and how well they spread over the model, when it is known. */
  | { kind: 'probes'; quality?: ProbeQuality }
  | { kind: 'pilot'; questions: number }
  /**
   * The cost of a query is what the questions of a measurement of the data agent ran: the file's DAX, set on the model's
   * cost, measured on the capacity events as the agent asked them, one person at a time.
   */
  | { kind: 'measurement'; questions: number }
  /** Not measured, and not typed: the planner never guesses what a query costs, so the forecast waits for it. */
  | { kind: 'none' }
  | { kind: 'own' };

/** A sample this large, from more than one agent, is firm enough to call the cost measured. */
export const FIRM_AGENT_REQUESTS = 100;
/** A pilot with fewer questions than this is only indicative (the Calibrate tab warns at the same number). */
export const FIRM_PILOT_QUESTIONS = 30;
/** A measurement of the data agent is held to the same bar as a pilot: from this many questions it is firm. */
export const FIRM_AGENT_QUESTIONS = FIRM_PILOT_QUESTIONS;
/** A reading shorter than this many days misses a normal week. */
export const MIN_LOAD_DAYS = 7;

const SOURCE_NAME = {
  'capacity-metrics': 'the Capacity Metrics app',
  fuam: 'FUAM',
  csv: 'a CSV file',
} as const;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The share of the days' consumption that spikes hold, as the app writes it everywhere: to a tenth of a point, the precision "material" is judged at. */
const shareOf = (pct: number) => formatPct(pct, 1);

function loadFactor(load: LoadEvidence): FactorBase {
  const label = 'Existing load';
  if (load.kind === 'new') {
    return { key: 'load', label, state: 'good', text: 'A new capacity: nothing else runs on it, so there is no existing load to read.' };
  }
  if (load.kind === 'manual') {
    return { key: 'load', label, state: 'weak', text: 'Entered by hand, not read from the capacity.' };
  }
  const problems: string[] = [];
  if (load.stale) problems.push('the data is old');
  if (load.windowDays < MIN_LOAD_DAYS) problems.push(`it covers only ${plural(load.windowDays, 'day', 'days')}`);
  if (load.days && load.days.used < THIN_DAYS) problems.push(`it rests on only ${plural(load.days.used, 'day', 'days')}`);
  if (load.sparse) problems.push('it has gaps');
  const { spikes } = load;
  const understated = spikes !== undefined && spikes.material && !spikes.kept;
  if (spikes && understated) {
    problems.push(`its ${plural(spikes.count, 'spike', 'spikes')} (readings above 500% of the capacity) ${spikes.count === 1 ? 'holds' : 'hold'} ${shareOf(spikes.sharePct)} of the days’ consumption, which the baseline leaves out`);
  }
  const keeps =
    spikes && spikes.material && spikes.kept
      ? ` The baseline keeps the consumption of its ${plural(spikes.count, 'spike', 'spikes')} (${shareOf(spikes.sharePct)} of the days’ consumption), spread evenly over the 24 hours of the day each was read in: an assumption.`
      : '';
  return {
    key: 'load',
    label,
    state: problems.length === 0 ? 'good' : 'fair',
    text: `Read from ${SOURCE_NAME[load.source]} over ${plural(load.windowDays, 'day', 'days')}${load.days ? `, of which the plan uses ${load.days.label}` : ''}${problems.length > 0 ? `, but ${problems.join(' and ')}` : ''}.${keeps}`,
  };
}

function agentFactor(agent: AgentEvidence): FactorBase {
  const label = 'Data agent cost per question';
  switch (agent.kind) {
    case 'excluded':
      return {
        key: 'agent',
        label,
        state: 'fair',
        text: 'Not counted: the forecast covers the DAX queries only. A Fabric data agent also bills its tokens to the capacity, usually far more than the DAX it writes.',
      };
    case 'history':
      if (agent.thin) {
        return { key: 'agent', label, state: 'weak', text: `Worked out from only ${plural(agent.requests, 'billing row', 'billing rows')} of other data agents on this capacity, too few to rely on.` };
      }
      return {
        key: 'agent',
        label,
        state: 'fair',
        text: `Worked out from the cost of ${plural(agent.requests, 'billing row', 'billing rows')} of ${plural(agent.agents, 'other data agent', 'other data agents')} on this capacity and the billing rows you said a question leaves. They are other agents than the one planned, and a different agent can cost twice or half as much: a reference, not a measurement of your agent.`,
      };
    case 'tokens':
      return {
        key: 'agent',
        label,
        state: 'fair',
        text: 'Worked out from the tokens you entered, at the published rates. That basis understates the cost (the tokens a run reports leave out most of the billed calls): measure the agent itself.',
      };
    case 'pilot':
      if (!agent.withAgent) {
        return {
          key: 'agent',
          label,
          state: 'fair',
          text: 'The pilot measured no data agent cost. That is right for a skill that uses an external LLM, but not for a Fabric data agent.',
        };
      }
      if (agent.questions < FIRM_PILOT_QUESTIONS) {
        return { key: 'agent', label, state: 'fair', text: `Measured in a pilot, but on only ${plural(agent.questions, 'question', 'questions')}.` };
      }
      return { key: 'agent', label, state: 'good', text: `Measured in a pilot with real users: ${plural(agent.questions, 'question', 'questions')}.` };
    case 'measured': {
      const raw = rawMeasured(agent);
      const spread = agent.precisionPct === null ? 'Its spread is not known.' : precisionSentence(agent.precisionPct).trim();
      const how = agent.entry === 'file' ? ' They were asked one at a time, by one person, so many users at once and row-level security are not in them.' : '';
      const old = agent.ageDays !== null && agent.ageDays >= DAYS_PER_MONTH ? ` It is ${monthsText(agent.ageDays)} old: instructions, examples and models change what a question costs.` : '';
      return {
        key: 'agent',
        label,
        state: stateOfRaw(raw),
        text: `Measured on ${plural(agent.questions, 'question', 'questions')}${agent.entry === 'typed' ? ', typed with how it was measured' : ' asked of the agent'}. ${spread}${how}${old}`,
      };
    }
    case 'none':
      return {
        key: 'agent',
        label,
        state: 'weak',
        text: 'Counted, but not set: the planner does not guess what a question costs in tokens. A pilot measures it, and so can the data agents this capacity already runs.',
      };
    case 'own':
      return { key: 'agent', label, state: 'fair', text: 'Your own estimate, from the tokens you entered or a number you typed.' };
  }
}

const CAUTION = {
  p95: 'Planned with the 95th percentile of a query, not the expected cost.',
  heaviest: 'Planned with the heaviest query seen: a cautious figure, not the expected cost.',
} as const;

/** The DAX cost is partly an assumption when the plan adds an extra cost for row-level security: nothing here measures it. */
function withRls(factor: FactorBase, rlsExtraPct: number): FactorBase {
  if (rlsExtraPct <= 0) return factor;
  return {
    ...factor,
    state: factor.state === 'good' ? 'fair' : factor.state,
    text: `${factor.text} Plus an assumed ${rlsExtraPct}% for row-level security, which is not measured.`,
  };
}

function daxFactor(dax: DaxEvidence, rlsExtraPct = 0, source: BaselineSourceId = DEFAULT_SOURCE, testQueries = source !== 'fuam'): FactorBase {
  // A pilot measures real questions of real users, so whatever security applies to them is in it already. Every other
  // cost, the history included, only has an extra for row-level security when the plan holds one.
  return dax.kind === 'pilot' ? baseDaxFactor(dax, source, testQueries) : withRls(baseDaxFactor(dax, source, testQueries), rlsExtraPct);
}

const rolesCaveat = (source: BaselineSourceId) =>
  `The model defines roles: the history has their cost for the queries that report viewers ran, and ${sourceName(source)} does not record roles, so it cannot say how many those were.`;

/** How a cost is measured further: with test queries when they are offered, else only a pilot does it. */
const measuresMore = (testQueries: boolean) => (testQueries ? 'Test queries measure' : 'A pilot with a few users measures');

/** When the queries of a burst ran, in what the source keeps: the Capacity Metrics app has hours, FUAM days. */
const burstWhen = (source: BaselineSourceId) => (source === 'fuam' ? 'on very few days' : 'within a few hours');

function baseDaxFactor(dax: DaxEvidence, source: BaselineSourceId, testQueries: boolean): FactorBase {
  const label = 'DAX cost per query';
  switch (dax.kind) {
    case 'history': {
      const caution = dax.basis === 'p95' || dax.basis === 'heaviest' ? ` ${CAUTION[dax.basis]}` : '';
      const roles = dax.roles ? ` ${rolesCaveat(source)}` : '';
      if (dax.thin) return { key: 'dax', label, state: 'fair', text: `Only ${plural(dax.queries, 'query', 'queries')} seen on this model.${caution}${roles}` };
      if (dax.burst) {
        return {
          key: 'dax',
          label,
          state: 'fair',
          text: `Measured on this model: ${plural(dax.queries, 'query', 'queries')}, but most of them ran ${burstWhen(source)}, so the average may not match what real questions cost.${caution}${roles}`,
        };
      }
      return { key: 'dax', label, state: dax.roles ? 'fair' : 'good', text: `Measured on this model: ${plural(dax.queries, 'query', 'queries')}.${caution}${roles}` };
    }
    case 'models':
      if (dax.measured === dax.total) {
        const caveats = [
          dax.thin ? 'some of them on few queries' : null,
          dax.burst ? `some of them mostly ${burstWhen(source)}` : null,
          dax.roles ? 'some with roles that the history may not include' : null,
        ].filter(Boolean);
        return {
          key: 'dax',
          label,
          state: caveats.length > 0 ? 'fair' : 'good',
          text: `Measured on all ${dax.total} models${caveats.length > 0 ? `, ${caveats.join(' and ')}` : ''}.${dax.cautious ? ' Some are planned with a cautious figure, not the expected cost.' : ''}`,
        };
      }
      return {
        key: 'dax',
        label,
        state: 'fair',
        text: `Measured on ${dax.measured} of ${dax.total} models. The others are not measured yet, or are your own numbers.`,
      };
    case 'probes': {
      const quality = dax.quality;
      if (!quality) return { key: 'dax', label, state: 'good', text: 'Measured with test queries on the model.' };
      const raw = probeScore(quality);
      const precision = quality.precisionPct === null ? 'too few to tell how steady the average is' : `average good to about ${quality.precisionPct < 10 ? quality.precisionPct.toFixed(1) : Math.round(quality.precisionPct)}%`;
      if (quality.questions) {
        const parts = [`${quality.queries} of your ${plural(quality.questions.asked, 'question', 'questions')} measured`, precision];
        return {
          key: 'dax',
          label,
          state: raw >= BAND.good[0] ? 'good' : 'fair',
          text: `Measured with your own questions on the model: ${parts.join('; ')}${quality.queries < 12 ? '; fewer than 12 questions' : ''}. The advisor wrote the queries and they ran as the app owner, so what your data agent writes, security and many users at once are not in them.`,
        };
      }
      const bits = [
        `${plural(quality.queries, 'test query', 'test queries')} measured`,
        precision,
        quality.coverageScore === null ? 'names not checked against the model' : `spread over the model ${quality.coverageScore}/100`,
      ];
      const caveats = [
        quality.mixOk === false ? 'the complexity planned is not the mix asked for' : null,
        quality.queries < 24 ? 'fewer than 24 queries' : null,
      ].filter(Boolean);
      return {
        key: 'dax',
        label,
        state: raw >= BAND.good[0] ? 'good' : 'fair',
        text: `Measured with test queries on the model: ${bits.join('; ')}${caveats.length > 0 ? `; ${caveats.join(' and ')}` : ''}. They ran as the app owner, so security and many users at once are not in them.`,
      };
    }
    case 'pilot':
      if (dax.questions < FIRM_PILOT_QUESTIONS) {
        return { key: 'dax', label, state: 'fair', text: `Measured in a pilot, but on only ${plural(dax.questions, 'question', 'questions')}.` };
      }
      return { key: 'dax', label, state: 'good', text: 'Measured in a pilot with real users.' };
    case 'measurement':
      return {
        key: 'dax',
        label,
        state: stateOfRaw(rawMeasurementDax(dax.questions)),
        text: `Measured on the ${plural(dax.questions, 'question', 'questions')} of a measurement of the data agent: the DAX queries it ran, one at a time, by one person. Security and many users at once are not in them.`,
      };
    case 'none':
      return {
        key: 'dax',
        label,
        state: 'weak',
        text: testQueries
          ? 'Not measured: the planner does not guess it. Read it from the model’s history, run test queries on the model, or measure your own questions (Calibrate tab).'
          : 'Not measured: the planner does not guess it. Read it from the model’s history, or run a pilot with a few users on the model and type what a query cost.',
      };
    case 'own':
      return { key: 'dax', label, state: 'fair', text: 'Typed by you.' };
  }
}

const USAGE: ConfidenceFactor = {
  key: 'usage',
  label: 'Users and questions',
  state: 'fair',
  score: 60,
  text: 'Your own estimates, and the biggest uncertainty left. Try other numbers to see how much they move the answer.',
};

/* ----------------------------------------------------------------------------------------- *
 * The numbers behind the states
 * ----------------------------------------------------------------------------------------- */

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** A factor's score always sits in the band of its state, so the number and the word say the same. */
const BAND: Record<FactorState, [number, number]> = { good: [75, 95], fair: [45, 74], weak: [5, 44] };
const fit = (state: FactorState, raw: number) => Math.round(clamp(raw, BAND[state][0], BAND[state][1]));

/** From the number of test queries, how steady their average is, how well they spread over the model and whether they kept to the mix asked for. */
export function probeScore(quality: ProbeQuality): number {
  const steady = quality.precisionPct === null ? 0.3 : clamp((40 - quality.precisionPct) / 35, 0, 1); // 5% 1, 40% 0
  if (quality.questions) {
    // The admin's own questions: how many were measured, how steady their average is, and how many of those given the
    // model could answer. How well they stand for real use is the admin's word, so it counts as fairly good, not measured.
    const count = clamp(Math.log2(Math.max(quality.queries, 1) / 4) / Math.log2(6), 0, 1); // 4 questions 0, 24 questions 1
    const answered = clamp(quality.queries / Math.max(quality.questions.asked, 1), 0, 1);
    return 40 + 45 * (0.3 * count + 0.3 * steady + 0.3 * 0.8 * answered + 0.1 * 0.8);
  }
  const count = clamp(Math.log2(Math.max(quality.queries, 1) / 6) / Math.log2(8), 0, 1); // 6 queries 0, 48 queries 1
  const spread = quality.coverageScore === null ? 0.4 : clamp(quality.coverageScore / 100, 0, 1);
  const mix = quality.mixOk === null ? 0.8 : quality.mixOk ? 1 : 0.5;
  return 40 + 45 * (0.3 * count + 0.3 * steady + 0.3 * spread + 0.1 * mix);
}

/**
 * A load whose spikes are left out is understated by their share s of what the capacity consumed: too low by s / (1 - s).
 * Each point of that share costs half a point of the load's raw score, up to 30 (the share beyond 60% changes nothing
 * more), so a load missing most of its consumption is at best fair, never good. A baseline that keeps the consumption holds
 * all of it, but rests on where it is placed (an even spread over the 24 hours of the day each spike was read in), which an
 * assumption costs 10.
 */
const SPIKE_PENALTY_PER_POINT = 0.5;
const SPIKE_PENALTY_CAP = 30;
const KEPT_SPIKES_PENALTY = 10;

function rawLoad(load: LoadEvidence): number {
  if (load.kind === 'new') return 90;
  if (load.kind === 'manual') return 25;
  let raw = 90;
  if (load.stale) raw -= 25;
  if (load.windowDays < MIN_LOAD_DAYS) raw -= Math.min(25, (MIN_LOAD_DAYS - load.windowDays) * 4);
  if (load.days && load.days.used < THIN_DAYS) raw -= Math.min(20, (THIN_DAYS - load.days.used) * 5);
  if (load.sparse) raw -= 10;
  if (load.spikes?.material) raw -= load.spikes.kept ? KEPT_SPIKES_PENALTY : Math.min(SPIKE_PENALTY_CAP, load.spikes.sharePct * SPIKE_PENALTY_PER_POINT);
  return raw;
}

/**
 * The score of a DAX cost that a measurement of the data agent set: how many questions ran the queries, on the scale the admin's
 * own questions are scored by (4 questions nothing, a firm number of them full), with the same ceiling: one person, one at a
 * time, on a warm model, so what the queries cost at many users at once and under row-level security is not measured.
 */
function rawMeasurementDax(questions: number): number {
  return 40 + 45 * clamp(Math.log2(Math.max(questions, 1) / 4) / Math.log2(FIRM_AGENT_QUESTIONS / 4), 0, 1);
}

function rawDax(dax: DaxEvidence, rlsExtraPct: number): number {
  let raw: number;
  switch (dax.kind) {
    case 'history':
      raw = 70 + Math.min(15, Math.log10(Math.max(1, dax.queries)) * 5);
      if (dax.thin) raw = Math.min(raw, 55);
      if (dax.burst) raw -= 15;
      if (dax.roles) raw -= 8;
      if (dax.basis === 'p95' || dax.basis === 'heaviest') raw -= 5;
      break;
    case 'models':
      raw = (dax.measured / dax.total) * 80 - (dax.thin ? 8 : 0) - (dax.burst ? 10 : 0) - (dax.roles ? 5 : 0);
      break;
    case 'probes':
      raw = dax.quality ? probeScore(dax.quality) : 76;
      break;
    case 'pilot':
      raw = 60 + 35 * Math.min(1, dax.questions / FIRM_PILOT_QUESTIONS);
      break;
    case 'measurement':
      raw = rawMeasurementDax(dax.questions);
      break;
    case 'none':
      raw = 0;
      break;
    case 'own':
      raw = 40;
      break;
  }
  // A pilot has whatever security applies in it; every other cost only has an extra for row-level security when the plan holds one.
  return dax.kind !== 'pilot' && rlsExtraPct > 0 ? raw - 8 : raw;
}

/** The state a raw score belongs to: the bands of `BAND`. */
function stateOfRaw(raw: number): FactorState {
  return raw >= BAND.good[0] ? 'good' : raw >= BAND.fair[0] ? 'fair' : 'weak';
}

const DAYS_PER_MONTH = 30;
const monthsText = (ageDays: number) => {
  const months = Math.floor(ageDays / DAYS_PER_MONTH);
  return `${months} ${months === 1 ? 'month' : 'months'}`;
};
/** An old measurement counts a little less: instructions, examples and models change what a question costs, and nothing says how fast. Two points a month, at most ten. */
const AGE_PENALTY_PER_MONTH = 2;
const AGE_PENALTY_CAP = 10;
/** From this age a measurement is worth doing again, and the next step says so: three months. */
const STALE_MEASUREMENT_DAYS = 3 * DAYS_PER_MONTH;
/** An average this far from steady (the standard error, in percent of it) is not firm whatever the number of questions. */
const LOOSE_PRECISION_PCT = 25;
/** The spread of fewer questions than this says nothing about how steady their average is: it counts for nothing, for or against. */
const MIN_SPREAD_QUESTIONS = 5;

/**
 * The score of a measured agent cost, from the figures: how many questions (30 questions, the bar a pilot is held to, reach 80;
 * twice that is full; one is 30 and a few are not a measurement), how steady their average was (the same scale as the test queries:
 * 5% is full, 40% and over nothing; a figure that was typed, or a handful of questions, has no spread to show, which counts as the
 * middle) and how old it is.
 */
function rawMeasured(agent: Extract<AgentEvidence, { kind: 'measured' }>): number {
  const count = clamp(Math.log2(Math.max(agent.questions, 1)) / Math.log2(2 * FIRM_AGENT_QUESTIONS), 0, 1);
  const steady = agent.precisionPct === null || agent.questions < MIN_SPREAD_QUESTIONS ? 0.5 : clamp((40 - agent.precisionPct) / 35, 0, 1);
  const age = agent.ageDays === null ? 0 : Math.min(AGE_PENALTY_CAP, AGE_PENALTY_PER_MONTH * Math.floor(Math.max(0, agent.ageDays) / DAYS_PER_MONTH));
  return 30 + 60 * count + 12 * (steady - 0.5) - age;
}

function rawAgent(agent: AgentEvidence): number {
  switch (agent.kind) {
    case 'excluded':
      return 55;
    case 'history':
      return agent.thin ? 30 : 60;
    case 'tokens':
      return 50;
    case 'pilot':
      return !agent.withAgent ? 60 : agent.questions < FIRM_PILOT_QUESTIONS ? 62 : 92;
    case 'measured':
      return rawMeasured(agent);
    case 'none':
      return 15;
    case 'own':
      return 50;
  }
}

/** How much each factor weighs in the strength of the evidence. */
export const EVIDENCE_WEIGHTS = { load: 0.3, dax: 0.45, agent: 0.15, usage: 0.1 } as const;

function splitNoteOf(agent: AgentEvidence): string | null {
  switch (agent.kind) {
    case 'excluded':
      return null;
    case 'history':
      return agent.thin
        ? 'The data agent cost rests on too few billing rows of other agents: confirm this split with a measurement of your agent.'
        : 'Worked out from other agents on this capacity: a measurement of your own agent would confirm this split.';
    case 'tokens':
      return 'The data agent cost is worked out from tokens, a basis that understates it: measure the agent to confirm this split.';
    case 'pilot':
      if (!agent.withAgent) return 'The pilot measured no data agent cost: type the tokens of a question in step 4 if the plan uses a Fabric data agent.';
      return agent.questions < FIRM_PILOT_QUESTIONS ? `Measured in a pilot of only ${plural(agent.questions, 'question', 'questions')}: add more to firm up this split.` : null;
    case 'measured':
      return agent.questions < FIRM_AGENT_QUESTIONS ? `Measured on only ${plural(agent.questions, 'question', 'questions')}: measure more to firm up this split.` : null;
    case 'none':
      return 'The data agent cost is not set: type the tokens of a question, or run a pilot, so this split rests on a measurement.';
    case 'own':
      return 'The data agent cost is your own estimate: a pilot would confirm this split.';
  }
}

export function confidenceOf(input: ConfidenceInput): Confidence {
  const source = input.source ?? DEFAULT_SOURCE;
  const testQueries = input.testQueries ?? source !== 'fuam';
  const load: ConfidenceFactor = ((base) => ({ ...base, score: fit(base.state, rawLoad(input.load)) }))(loadFactor(input.load));
  const agent: ConfidenceFactor = ((base) => ({ ...base, score: fit(base.state, rawAgent(input.agent)) }))(agentFactor(input.agent));
  const dax: ConfidenceFactor = ((base) => ({ ...base, score: fit(base.state, rawDax(input.dax, input.rlsExtraPct ?? 0)) }))(daxFactor(input.dax, input.rlsExtraPct, source, testQueries));
  const evidence = Math.round(EVIDENCE_WEIGHTS.load * load.score + EVIDENCE_WEIGHTS.dax * dax.score + EVIDENCE_WEIGHTS.agent * agent.score + EVIDENCE_WEIGHTS.usage * USAGE.score);

  const states = [load.state, dax.state, agent.state];
  const level: ConfidenceLevel = states.includes('weak') ? 'low' : states.every((state) => state === 'good') ? 'high' : 'medium';

  let next: string | null = null;
  if (input.dax.kind === 'none') {
    next = testQueries
      ? 'Measure what a query costs on the model: read it from the history, run test queries (step 4), or measure your own questions on the Calibrate tab.'
      : 'Measure what a query costs on the model: read it from the history (step 4), or run a pilot with a few users and type what a query cost.';
  } else if (input.dax.kind === 'history' && input.dax.thin) {
    next = `Only ${plural(input.dax.queries, 'query was', 'queries were')} seen on this model. ${measuresMore(testQueries)} more.`;
  } else if ((input.dax.kind === 'history' || input.dax.kind === 'models') && input.dax.burst) {
    next = `Most of the queries seen ran ${burstWhen(source)}. ${measuresMore(testQueries)} what real ones cost.`;
  } else if ((input.dax.kind === 'history' || input.dax.kind === 'models') && input.dax.roles) {
    next = `The model defines roles and ${sourceName(source)} cannot say how much of the history comes from their members: a pilot with a few members of the roles measures their cost.`;
  } else if ((input.rlsExtraPct ?? 0) > 0 && input.dax.kind !== 'pilot') {
    next = 'Row-level security is an assumption here. A pilot with a few users of the roles measures it, and shows what the queries really cost them.';
  } else if (input.load.kind === 'manual') {
    next = 'Read the load from FUAM instead of typing it.';
  } else if (input.load.kind === 'read' && input.load.stale) {
    next =
      input.load.source === 'fuam'
        ? 'Refresh FUAM (run its Load_Capacity_Metrics_E2E pipeline) and read the load again.'
        : 'Refresh the Capacity Metrics model and read the load again.';
  } else if (input.load.kind === 'read' && input.load.spikes?.material && !input.load.spikes.kept) {
    next = `Read the load in step 2 and keep the consumption of the spikes the baseline leaves out: they hold ${shareOf(input.load.spikes.sharePct)} of the days’ consumption.`;
  } else if (input.agent.kind === 'excluded') {
    next = 'If your questions go through a Fabric data agent, count its cost too (step 4): its tokens are billed to the capacity as well.';
  } else if (input.agent.kind === 'none') {
    next = 'Set the data agent’s cost per question (step 4): measure the agent with scripts/measure-data-agent.mjs and load the file, or type a measured figure.';
  } else if (input.agent.kind === 'measured' && (input.agent.questions < FIRM_AGENT_QUESTIONS || (input.agent.precisionPct ?? 0) >= LOOSE_PRECISION_PCT)) {
    next = `Measure more questions: from ${FIRM_AGENT_QUESTIONS} up, with an average that holds steady, a measurement is firm (scripts/measure-data-agent.mjs).`;
  } else if (input.agent.kind === 'measured' && input.agent.ageDays !== null && input.agent.ageDays >= STALE_MEASUREMENT_DAYS) {
    next = `Measure the agent again: this measurement is ${monthsText(input.agent.ageDays)} old, and instructions, examples and models change what a question costs.`;
  } else if (input.agent.kind === 'history' && input.agent.thin) {
    next = `Only ${plural(input.agent.requests, 'billing row was', 'billing rows were')} seen. Measure your own agent with scripts/measure-data-agent.mjs (step 4).`;
  } else if (input.agent.kind === 'history' || input.agent.kind === 'tokens') {
    next = `Measure the data agent itself (${FIRM_AGENT_QUESTIONS} questions or more) with scripts/measure-data-agent.mjs and load the file in step 4.`;
  } else if (input.agent.kind === 'pilot' && !input.agent.withAgent) {
    next = 'Add the data agent’s cost to the plan (step 4: type the tokens of a question) if the plan uses a Fabric data agent.';
  } else if (input.agent.kind === 'pilot' && input.agent.questions < FIRM_PILOT_QUESTIONS) {
    next = `Add pilot questions: from ${FIRM_PILOT_QUESTIONS} up, the measurement is firm.`;
  } else if (agent.state === 'fair') {
    next = 'A pilot with a few users would confirm the data agent’s cost.';
  }

  return { level, factors: [load, dax, agent, USAGE], evidence, next, splitNote: splitNoteOf(input.agent), input };
}

/* ----------------------------------------------------------------------------------------- *
 * The score of a forecast
 * ----------------------------------------------------------------------------------------- */

/**
 * What of a plan the score needs: whether a capacity fits, and how far the planned AI load can grow before the recommended
 * one stops fitting. That growth is counted on the load with the margin; `aiMarginPct` turns it back into times the
 * estimate itself, which is the room the sizing really has for an estimate that is too low.
 */
export interface ScoredPlan {
  recommended: unknown;
  recommendedHeadroom: number | null;
  /** The margin on the AI's CU-seconds the plan includes, in percent. Absent means none. */
  aiMarginPct?: number;
}

export interface ConfidenceScore {
  /** 0 to 100: how far the CU estimate and the sizing can be leaned on. A judgement from the evidence, not a statistical guarantee. */
  score: number;
  level: ConfidenceLevel;
  /** The strength of the evidence behind the forecast, 0 to 100. */
  evidence: number;
  /** The discount the sizing margin gives: 1 when the recommended capacity absorbs twice the estimated AI load, down to 0.65 when it has no margin. */
  marginFactor: number;
  /** How many times the estimated AI load (the margin included in the sizing, not in the estimate) the recommended capacity absorbs within policy. Null when no capacity fits. */
  marginScale: number | null;
  /** The margin on the AI's CU-seconds the sizing included, in percent. */
  aiMarginPct: number;
}

/** Below this the score is low, from this it is high. */
export const LOW_BELOW = 50;
export const HIGH_FROM = 75;
/** A forecast whose recommended capacity absorbs this many times the estimated AI load has all the margin it needs. */
export const FULL_MARGIN = 2;
export const MARGIN_FLOOR = 0.65;

function marginOf(plan: ScoredPlan): { factor: number; scale: number | null } {
  if (!plan.recommended || plan.recommendedHeadroom === null) return { factor: MARGIN_FLOOR + (1 - MARGIN_FLOOR) * 0.5, scale: null };
  const padding = 1 + Math.max(0, plan.aiMarginPct ?? 0) / 100;
  const scale = plan.recommendedHeadroom * padding;
  const reach = clamp(Math.log(Math.max(1, scale)) / Math.log(FULL_MARGIN), 0, 1);
  return { factor: MARGIN_FLOOR + (1 - MARGIN_FLOOR) * reach, scale };
}

/**
 * The score of a forecast: the strength of the evidence behind it, discounted when the recommended capacity has little
 * margin (a small error in the planned load would change the recommendation), and never above what the weakest factor
 * allows: a weak factor keeps it low, and anything short of strong keeps it from high.
 */
export function scoreConfidence(confidence: Confidence, plan: ScoredPlan): ConfidenceScore {
  const { factor, scale } = marginOf(plan);
  const states = confidence.factors.filter((f) => f.key !== 'usage').map((f) => f.state);
  const cap = states.includes('weak') ? LOW_BELOW - 1 : states.every((s) => s === 'good') ? 100 : HIGH_FROM - 1;
  const score = Math.round(Math.min(confidence.evidence * factor, cap));
  return {
    score,
    level: score >= HIGH_FROM ? 'high' : score >= LOW_BELOW ? 'medium' : 'low',
    evidence: confidence.evidence,
    marginFactor: factor,
    marginScale: scale,
    aiMarginPct: Math.max(0, plan.aiMarginPct ?? 0),
  };
}

export interface RaiseOption {
  text: string;
  /** What the score would gain, in points. */
  gain: number;
}

const STRONG_PROBES: ProbeQuality = { queries: 48, executions: 48, precisionPct: 12, coverageScore: 95, mixOk: true };
/** What a good measurement of the data agent looks like: a firm number of questions, a steady average (the same 12% as for test queries), measured today. */
const STRONG_AGENT: Extract<AgentEvidence, { kind: 'measured' }> = { kind: 'measured', entry: 'file', questions: FIRM_AGENT_QUESTIONS, precisionPct: 12, ageDays: 0 };
/** What a good measurement of the admin's own questions looks like: this many of them, all answered, and a steady average. */
export const FIRM_QUESTIONS = 24;
const STRONG_QUESTIONS: ProbeQuality = { queries: FIRM_QUESTIONS, executions: FIRM_QUESTIONS, precisionPct: 10, coverageScore: null, mixOk: null, questions: { asked: FIRM_QUESTIONS } };

/**
 * What would raise the score most, each worked out by giving the forecast that better evidence and scoring it again.
 * Only steps worth at least two points are listed.
 */
export function raiseOptions(confidence: Confidence, plan: ScoredPlan): RaiseOption[] {
  const { input } = confidence;
  const base = scoreConfidence(confidence, plan).score;
  const candidates: { text: string; input: ConfidenceInput }[] = [];
  const add = (text: string, change: Partial<ConfidenceInput>) => candidates.push({ text, input: { ...input, ...change } });

  if (input.load.kind === 'manual') add('Read the load from FUAM instead of typing it.', { load: { kind: 'read', source: 'fuam', stale: false, sparse: false, windowDays: 14 } });
  if (input.load.kind === 'read' && input.load.stale) add('Refresh the source and read the load again.', { load: { ...input.load, stale: false } });
  if (input.load.kind === 'read' && input.load.spikes?.material && !input.load.spikes.kept) {
    add('Read the load in step 2 and keep the consumption of the spikes the baseline leaves out: a baseline that holds all of what the capacity consumed.', { load: { ...input.load, spikes: { ...input.load.spikes, kept: true } } });
  }
  if (input.load.kind === 'read' && input.load.days && input.load.days.used < THIN_DAYS) add('Plan with more days of the history (step 2).', { load: { ...input.load, days: { ...input.load.days, used: THIN_DAYS } } });

  const dax = input.dax;
  if (dax.kind === 'probes' && dax.quality && !dax.quality.questions && probeScore(dax.quality) < probeScore(STRONG_PROBES)) {
    add('Run more test queries (48 or more), spread over the model, in step 4.', { dax: { kind: 'probes', quality: { ...STRONG_PROBES, queries: Math.max(48, dax.quality.queries), coverageScore: Math.max(95, dax.quality.coverageScore ?? 0) } } });
  }
  if (dax.kind === 'probes' && dax.quality?.questions && probeScore(dax.quality) < probeScore(STRONG_QUESTIONS)) {
    const asked = Math.max(FIRM_QUESTIONS, dax.quality.questions.asked);
    add(`Measure more of your own questions (${FIRM_QUESTIONS} or more, all answered) on the Calibrate tab.`, { dax: { kind: 'probes', quality: { ...STRONG_QUESTIONS, queries: asked, questions: { asked } } } });
  }
  if (dax.kind !== 'pilot' && dax.kind !== 'none' && !(dax.kind === 'probes' && dax.quality?.questions)) {
    add(`Measure your own questions (${FIRM_QUESTIONS} or more) on the Calibrate tab.`, { dax: { kind: 'probes', quality: STRONG_QUESTIONS } });
  }

  const agent = input.agent;
  if (agent.kind === 'excluded') add(`Count the data agent’s own cost if you use one (step 4), measured with scripts/measure-data-agent.mjs (${FIRM_AGENT_QUESTIONS} questions or more) or in a pilot.`, { agent: STRONG_AGENT });
  if (agent.kind === 'none' || agent.kind === 'own' || agent.kind === 'tokens' || agent.kind === 'history') add(`Measure the data agent itself (${FIRM_AGENT_QUESTIONS} questions or more) with scripts/measure-data-agent.mjs and load the file in step 4.`, { agent: STRONG_AGENT });
  if (agent.kind === 'measured' && agent.questions < FIRM_AGENT_QUESTIONS) {
    add(`Measure ${FIRM_AGENT_QUESTIONS} questions or more of the agent with scripts/measure-data-agent.mjs and load the file in step 4.`, { agent: { ...agent, questions: FIRM_AGENT_QUESTIONS, precisionPct: agent.precisionPct === null ? null : Math.min(agent.precisionPct, STRONG_AGENT.precisionPct ?? 12) } });
  } else if (agent.kind === 'measured' && (agent.precisionPct ?? 0) >= LOOSE_PRECISION_PCT) {
    add('Measure more questions of the agent, of the kinds people ask, so that their average holds steady (scripts/measure-data-agent.mjs).', { agent: { ...agent, precisionPct: STRONG_AGENT.precisionPct } });
  }
  if (agent.kind === 'measured' && agent.ageDays !== null && agent.ageDays >= STALE_MEASUREMENT_DAYS) {
    add(`Measure the agent again: this measurement is ${monthsText(agent.ageDays)} old.`, { agent: { ...agent, ageDays: 0 } });
  }

  const options: RaiseOption[] = candidates
    .map((candidate) => ({ text: candidate.text, gain: scoreConfidence(confidenceOf(candidate.input), plan).score - base }))
    .filter((option) => option.gain >= 2);

  // A plan with little margin gains from the margin itself: say so when it is the reason.
  const { factor, scale } = marginOf(plan);
  if (scale !== null && factor < 0.9) {
    const gain = scoreConfidence({ ...confidence, evidence: confidence.evidence }, { recommended: true, recommendedHeadroom: FULL_MARGIN }).score - base;
    if (gain >= 2) {
      options.push({ text: `The recommended capacity absorbs only ${scale.toFixed(2)} times the estimated AI load: a larger margin on the AI’s CU-seconds (step 4), a size up, or fewer planned users leaves more room for what is not measured.`, gain });
    }
  }
  return options.sort((a, b) => b.gain - a.gain).slice(0, 3);
}
