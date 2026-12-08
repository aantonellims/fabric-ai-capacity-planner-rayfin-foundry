/**
 * Turns what the flow knows into the evidence `confidenceOf` weighs, so the rules for "what is this forecast
 * resting on" are written once and tested without a screen.
 *
 * The forecast counts the DAX queries of each model: the model's own history, test queries run by the advisor, a
 * pilot, or the admin's own number, judged model by model; a cost nobody measured or typed is `none`, and the planner
 * never guesses one. The data agent's own cost is counted only when the admin asks for it; its evidence is the
 * capacity's history of data agents, a pilot or the admin's own number, and it is the same for every model.
 *
 * A measurement counts only while the plan still holds the number it gave: once the admin edits it, the number
 * is the admin's own. What an untouched cost holds is its `reference`: what the flow wrote there, or nothing.
 */
import type { BaselineSource, CapacityBaseline, EvidenceLevel } from '@/lib/advisor/contracts';
import type { LoadSource } from '@/lib/advisor/tools';
import type { BaselinePreset, SpikeReport, AgentBasis } from '@/lib/planner/types';

import type { AgentEvidence, DaxEvidence, LoadEvidence, ProbeQuality } from './confidence';
import { costFor, daxUsable, MIN_AGENT_REQUESTS, type Calibration, type CostBasis } from './history';

/** The numbers of a DAX cost that have their own evidence. */
export interface CostValues {
  daxCuMedian: number;
  daxCuP95: number;
}

// The flow writes DAX costs to six decimals (`daxFromMean`).
const DAX_TOLERANCE = 0.0000005;
const near = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;

/** True when both are the same DAX cost, to the precision the flow writes. */
export const sameDax = (a: CostValues, b: CostValues) =>
  near(a.daxCuMedian, b.daxCuMedian, DAX_TOLERANCE) && near(a.daxCuP95, b.daxCuP95, DAX_TOLERANCE);

/** One chosen model's DAX cost, and what is known about it. */
export interface ModelCost {
  /** What the history measured for this model. Null before it was read. */
  calibration: Calibration | null;
  /** The flow wrote the history into this model's cost. */
  applied: boolean;
  /** Which of the history's figures the flow wrote (the average unless the admin chose another). */
  basis: CostBasis;
  /** The extra cost the plan holds for row-level security, when the admin said it applies. */
  rlsExtraPct?: number;
  /** Power BI reports that the model defines roles. */
  roles?: boolean;
  /** What the cost holds if nobody touched it since: what the flow wrote, or else nothing (the model's cost starts empty). */
  reference: CostValues;
  /** What the cost holds now. Null when the model's workload is not on a cost of its own, as after a pilot. */
  current: CostValues | null;
  /** What the test queries that measured this model's cost were like, when the plan holds their average. */
  probe?: ProbeQuality | null;
  /** The cost of a query is what a measurement of the data agent set (the plan still holds those figures): how many questions it is from. */
  measurement?: { questions: number } | null;
}

/** A load the import dialog set (FUAM, or a reading the admin took there), not the flow's own reading. */
export interface ImportedLoad {
  source: Exclude<BaselineSource, 'manual'>;
  stale: boolean;
  sparse: boolean;
  windowDays: number;
}

/** The data agent's own cost in the plan. */
export interface AgentCost {
  /** The plan counts the tokens of the data agent. */
  counted: boolean;
  /** CU seconds per question the plan holds for it. Null when the questions are measured ones, as in a pilot. */
  cuSeconds: number | null;
  /** What the history measured for the billing rows of the data agents of the capacity. Not evidence of the cost of a question by itself: only the basis the plan holds is. */
  calibration?: Calibration['agent'] | null;
  /** What the figure rests on (a measurement, the billing rows of the capacity's agents, the tokens), while the plan still holds the figure it gave. */
  basis?: AgentBasis | null;
}

export interface EvidenceInput {
  baselinePreset: BaselinePreset;
  /** Where the existing load came from, as the advisor tracks it. */
  load: LoadSource;
  /** The reading the flow made, when it made one: its length and gaps. */
  loadBaseline: CapacityBaseline | null;
  /** The load was set in the import dialog, so the flow's own reading does not describe it. */
  imported: ImportedLoad | null;
  /** The days of the flow's own reading the plan is made from, when the admin chose them. */
  loadDays?: { used: number; label: string } | null;
  /** The readings above 500% of the capacity in the days the load was made from, as the plan's baseline carries them: null or absent when there are none. */
  baselineSpikes?: SpikeReport | null;
  /** How much evidence the cost per question has, as the advisor tracks it. */
  evidence: EvidenceLevel;
  /** The advisor wrote that evidence (probes, or a patch the admin approved), not the flow. */
  advisorMark: boolean;
  acceptThin: boolean;
  /** The chosen models, in the order they were chosen. */
  models: ModelCost[];
  agent: AgentCost;
  /** With no model chosen (the numbers are entered by hand), what a query costs is typed. */
  handCostTyped: boolean;
  /** The measured questions the plan rests on, when it rests on a pilot. */
  pilot: { questions: number; withAgent: boolean } | null;
  /** The day it is, for how old a measurement is. The clock when absent. */
  now?: Date;
}

export type DaxSource =
  /**
   * `roles` is true when the model defines roles and the plan holds no extra cost for them: the history includes
   * them only if report viewers ran its queries, which the Capacity Metrics app cannot say.
   */
  | { kind: 'history'; queries: number; thin: boolean; burst: boolean; basis: CostBasis; roles: boolean }
  /** `none`: nobody measured or typed what a query costs on this model, so the plan holds nothing. */
  | { kind: 'probes'; quality?: ProbeQuality }
  /** The questions of a measurement of the data agent ran the queries whose cost the model holds. */
  | { kind: 'measurement'; questions: number }
  | { kind: 'own' | 'none' };

/** Where one model's DAX cost comes from. */
export function daxSourceOf(model: ModelCost, context: { acceptThin: boolean; advisorMark: boolean }): DaxSource {
  if (model.measurement) return { kind: 'measurement', questions: model.measurement.questions };
  const measured = model.calibration?.dax;
  const untouched = model.current === null || sameDax(model.reference, model.current);
  if (model.applied && untouched && daxUsable(measured, context.acceptThin)) {
    // A basis the history cannot give any more (it was read again) is the average, which is what the plan then holds.
    const basis = costFor(measured, model.basis) === null ? 'average' : model.basis;
    // Queries that ran together drag the average away; a plan on P95 or the heaviest query does not rest on the average.
    return {
      kind: 'history',
      queries: measured.queries,
      thin: measured.sufficiency === 'thin',
      burst: measured.burst !== null && basis === 'average',
      basis,
      roles: model.roles === true && (model.rlsExtraPct ?? 0) === 0,
    };
  }
  // A cost cleared to nothing is a cost nobody gave, whatever it was before.
  if (model.current !== null && !(model.current.daxCuMedian > 0)) return { kind: 'none' };
  // Numbers that changed after the flow set them were measured by test queries (the advisor wrote them), or typed by the admin.
  if (!untouched) return context.advisorMark ? { kind: 'probes', ...(model.probe ? { quality: model.probe } : {}) } : { kind: 'own' };
  return { kind: 'none' };
}

const DAY_MS = 86_400_000;

/** How many whole days old a measurement of that UTC day is, today; null when its day is not one. A day to come is 0. */
export function measurementAgeDays(measuredOn: string, now: Date = new Date()): number | null {
  const time = Date.parse(`${measuredOn}T00:00:00Z`);
  if (Number.isNaN(time)) return null;
  return Math.max(0, Math.floor((now.getTime() - time) / DAY_MS));
}

function agentEvidenceOf(input: EvidenceInput): AgentEvidence {
  const { agent, evidence } = input;
  if (!agent.counted) return { kind: 'excluded' };
  if (evidence === 'L3') return { kind: 'pilot', questions: input.pilot?.questions ?? 0, withAgent: input.pilot?.withAgent ?? false };
  if (agent.cuSeconds === null) return { kind: 'own' };
  if (agent.cuSeconds <= 0) return { kind: 'none' };

  const measurement = agent.basis;
  if (measurement?.kind === 'measured') {
    return { kind: 'measured', entry: measurement.entry, questions: measurement.questions, precisionPct: measurement.precisionPct ?? null, ageDays: measurementAgeDays(measurement.measuredOn, input.now) };
  }
  // The history of the capacity's agents counts only through a basis: the cost of a billing row is not the cost of a question.
  if (measurement?.kind === 'rows') return { kind: 'history', requests: measurement.rows, agents: measurement.agents, thin: measurement.rows < MIN_AGENT_REQUESTS };
  if (measurement?.kind === 'tokens') return { kind: 'tokens' };
  return { kind: 'own' };
}

export function evidenceFor(input: EvidenceInput): { load: LoadEvidence; agent: AgentEvidence; dax: DaxEvidence; rlsExtraPct: number } {
  const { evidence, models } = input;
  const spikes = input.baselineSpikes
    ? { spikes: { count: input.baselineSpikes.count, sharePct: input.baselineSpikes.sharePct, material: input.baselineSpikes.material, kept: input.baselineSpikes.mode === 'kept' } }
    : {};

  let load: LoadEvidence;
  if (input.baselinePreset === 'none') load = { kind: 'new' };
  else if (input.load.source === 'manual') load = { kind: 'manual' };
  else if (input.imported) {
    load = {
      kind: 'read',
      source: input.imported.source,
      stale: input.imported.stale,
      sparse: input.imported.sparse,
      windowDays: input.imported.windowDays,
      ...spikes,
    };
  } else {
    load = {
      kind: 'read',
      source: input.load.source,
      stale: input.load.stale,
      sparse: input.loadBaseline?.quality.flags.includes('sparse') ?? false,
      windowDays: input.loadBaseline?.window.days ?? 14,
      ...(input.loadDays ? { days: input.loadDays } : {}),
      ...spikes,
    };
  }

  const agent = agentEvidenceOf(input);

  let dax: DaxEvidence;
  if (evidence === 'L3') dax = { kind: 'pilot', questions: input.pilot?.questions ?? 0 };
  else if (models.length === 0) dax = { kind: input.handCostTyped ? 'own' : 'none' };
  else if (models.length === 1) {
    const only = daxSourceOf(models[0], input);
    dax =
      only.kind === 'history'
        ? { kind: 'history', queries: only.queries, thin: only.thin, burst: only.burst, basis: only.basis, roles: only.roles }
        : only.kind === 'probes'
          ? { kind: 'probes', ...(only.quality ? { quality: only.quality } : {}) }
          : only.kind === 'measurement'
            ? { kind: 'measurement', questions: only.questions }
            : { kind: only.kind };
  } else {
    const sources = models.map((model) => daxSourceOf(model, input));
    const measured = sources.filter((s) => s.kind === 'history' || s.kind === 'probes' || s.kind === 'measurement').length;
    if (measured === 0) dax = { kind: sources.every((s) => s.kind === 'own') ? 'own' : 'none' };
    else {
      dax = {
        kind: 'models',
        measured,
        total: sources.length,
        thin: sources.some((s) => s.kind === 'history' && s.thin),
        burst: sources.some((s) => s.kind === 'history' && s.burst),
        roles: sources.some((s) => s.kind === 'history' && s.roles),
        cautious: sources.some((s) => s.kind === 'history' && (s.basis === 'p95' || s.basis === 'heaviest')),
      };
    }
  }

  return { load, agent, dax, rlsExtraPct: Math.max(0, ...models.map((model) => model.rlsExtraPct ?? 0)) };
}
