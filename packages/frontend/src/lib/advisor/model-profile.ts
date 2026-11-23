/**
 * Complexity profile of a semantic model, computed from the signals the advisor agent reads.
 *
 * The score is a ranking aid that says how risky a model is. It is never a CU figure and it chooses no cost:
 * what a query costs is measured (the model's own history, or approved test queries), not guessed from the profile.
 * Some signals can be hidden from the agent (measure expressions, row-level security): each unknown adds a
 * documented assumption and lowers the confidence instead of being silently treated as zero.
 */
import type { ModelProfile, ModelSignals, RiskFlag } from './contracts';

export type ScoreKey = 'storage' | 'size' | 'relationships' | 'measures' | 'calculated' | 'security';

export interface ScorePart {
  key: ScoreKey;
  label: string;
  /** Points after the cap of the part. Can be fractional (the measure logic uses steps of 0.2 to 0.5). */
  points: number;
  cap: number;
  /** The share of `points` that rests on an assumption about an unknown signal. */
  assumed: number;
  /** One plain sentence on what drives the points. */
  detail: string;
}

export interface ScoreBreakdown {
  parts: ScorePart[];
  /** Sum of the parts, rounded and clamped to 0..100. */
  score: number;
  /** Unknown signals that lower the confidence, in plain words. */
  unknowns: string[];
  sizeUnknown: boolean;
  logicUnknown: boolean;
}

/** The words the profile uses for the signals it could not read. */
export const UNKNOWN_SIZES = 'table sizes';
export const UNKNOWN_LOGIC = 'measure logic';
export const UNKNOWN_RLS = 'row-level security';

/** Why each of them can stay unknown, when the reading that was tried did not say more. */
const DEFAULT_REASONS: Readonly<Record<string, string>> = {
  [UNKNOWN_SIZES]: 'Row counts were not read for this model.',
  [UNKNOWN_LOGIC]: 'The model returned no measure expressions to the account the app reads with, so only its structure is judged.',
  [UNKNOWN_RLS]: 'Whether the model defines roles was not read.',
};

/** What the agent does after a profile: the profile sets no cost, so a cost is measured. */
export const PROFILE_NEXT_STEP =
  'The profile sets no cost by itself. Plan probes (plan_probes) to run sample queries on the model, then read what they cost (read_probe_costs, evidence L2).';

/** Points assumed for a size or a measure logic that could not be read. */
const ASSUMED_SIZE_POINTS = 6;
const ASSUMED_LOGIC_POINTS = 4;

type Steps = readonly (readonly [limit: number, points: number])[];

const ROW_STEPS: Steps = [
  [1e6, 0],
  [1e7, 4],
  [1e8, 9],
  [1e9, 14],
];
const MODEL_MB_STEPS: Steps = [
  [100, 0],
  [1_000, 4],
  [10_000, 9],
  [50_000, 14],
];
const TOP_SIZE_POINTS = 20;

const LOGIC_RULES = [
  { key: 'iteratorsOverLargeTables', each: 2, cap: 6, noun: 'iterators over large tables' },
  { key: 'distinctCounts', each: 0.5, cap: 3, noun: 'distinct counts' },
  { key: 'nestedCalculate', each: 0.2, cap: 2, noun: 'nested CALCULATE calls' },
  { key: 'timeIntelligence', each: 0.25, cap: 2, noun: 'time-intelligence measures' },
  { key: 'topNOrRank', each: 0.5, cap: 1, noun: 'TOPN or RANK measures' },
  { key: 'dynamicSegmentation', each: 1, cap: 2, noun: 'dynamic segmentation measures' },
] as const;

const WIDE_MODEL_COLUMNS = 1000;
const MANY_MEASURES_FLAG = 150;

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const oneDecimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const pts = (value: number) => oneDecimal.format(value);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function joinWords(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function stepPoints(value: number, steps: Steps): number {
  for (const [limit, points] of steps) if (value < limit) return points;
  return TOP_SIZE_POINTS;
}

function formatMb(mb: number): string {
  return mb >= 1_000 ? `${oneDecimal.format(mb / 1_000)} GB` : `${oneDecimal.format(mb)} MB`;
}

function tableCount(signals: ModelSignals): number {
  const { import: imported, directQuery, dual, directLake } = signals.storage;
  // Signals come from an agent: trust the larger of the two counts rather than a share above 100%.
  return Math.max(signals.tables.total, imported + directQuery + dual + directLake);
}

function storagePart(signals: ModelSignals): ScorePart {
  const { directQuery, dual, directLake } = signals.storage;
  const tables = tableCount(signals);
  const share = tables > 0 ? directQuery / tables : 0;

  let points = 0;
  if (directQuery > 0) points += 12;
  if (directQuery > 0 && share >= 0.5) points += 8;
  if (directLake > 0) points += 4;
  if (dual > 0) points += 2;
  points = Math.min(30, points);

  const facts: string[] = [];
  if (directQuery > 0) facts.push(`${directQuery} of ${tables} tables use DirectQuery`);
  if (directLake > 0) facts.push(`${directLake} ${plural(directLake, 'table uses', 'tables use')} Direct Lake`);
  if (dual > 0) facts.push(`${dual} ${plural(dual, 'table is', 'tables are')} Dual`);

  return {
    key: 'storage',
    label: 'Storage mode',
    points,
    cap: 30,
    assumed: 0,
    detail:
      points > 0
        ? `Storage mode adds ${pts(points)} points: ${facts.join(', ')}.`
        : 'Storage mode adds nothing: every table is in Import mode.',
  };
}

function sizePart(signals: ModelSignals): ScorePart {
  let base: number;
  let assumed = 0;
  let source: string;
  if (signals.largestTableRows !== null) {
    base = stepPoints(signals.largestTableRows, ROW_STEPS);
    source = `the largest table has about ${compact.format(signals.largestTableRows)} rows`;
  } else if (signals.modelSizeMb !== null) {
    base = stepPoints(signals.modelSizeMb, MODEL_MB_STEPS);
    source = `the model is about ${formatMb(signals.modelSizeMb)}`;
  } else {
    base = assumed = ASSUMED_SIZE_POINTS;
    source = 'sizes could not be read, so a moderate size is assumed';
  }

  const wide = signals.columns.total >= WIDE_MODEL_COLUMNS;
  const points = Math.min(20, base + (wide ? 4 : 0));
  return {
    key: 'size',
    label: 'Table size',
    points,
    cap: 20,
    assumed: Math.min(assumed, points),
    detail: `Table size adds ${pts(points)} points: ${source}${wide ? `; the model also has ${signals.columns.total} columns` : ''}.`,
  };
}

function relationshipsPart(signals: ModelSignals): ScorePart {
  const { total, manyToMany, bidirectional } = signals.relationships;
  const points = Math.min(
    18,
    Math.min(10, 3 * manyToMany) + Math.min(5, 2 * bidirectional) + (total >= 30 ? 3 : 0)
  );
  const facts: string[] = [];
  if (manyToMany > 0) facts.push(`${manyToMany} many-to-many`);
  if (bidirectional > 0) facts.push(`${bidirectional} bidirectional`);
  if (total >= 30) facts.push(`${total} relationships in all`);
  return {
    key: 'relationships',
    label: 'Relationships',
    points,
    cap: 18,
    assumed: 0,
    detail:
      points > 0
        ? `Relationships add ${pts(points)} points: ${facts.join(', ')}.`
        : 'Relationships add nothing: they are one-to-many with one filter direction.',
  };
}

function measuresPart(signals: ModelSignals): ScorePart {
  const total = signals.measures.total;
  const breadth = total >= 300 ? 9 : total >= 150 ? 6 : total >= 50 ? 3 : 0;
  const logic = signals.measureLogic;

  let logicPoints: number;
  let assumed = 0;
  const facts: string[] = [];
  if (logic === null) {
    logicPoints = assumed = ASSUMED_LOGIC_POINTS;
  } else {
    const rules = LOGIC_RULES.map((rule) => ({
      rule,
      count: logic[rule.key],
      points: Math.min(rule.cap, roundTo(logic[rule.key] * rule.each, 2)),
    }));
    logicPoints = Math.min(
      13,
      rules.reduce((sum, r) => sum + r.points, 0)
    );
    for (const r of rules.filter((x) => x.points > 0).sort((a, b) => b.points - a.points).slice(0, 3)) {
      facts.push(`${r.count} ${r.rule.noun}`);
    }
  }

  const points = Math.min(22, breadth + logicPoints);
  const parts: string[] = [];
  if (breadth > 0) parts.push(`${total} measures`);
  parts.push(...facts);
  if (logic === null) parts.push(`measure logic could not be read, so ${ASSUMED_LOGIC_POINTS} points are assumed`);

  return {
    key: 'measures',
    label: 'Measures',
    points,
    cap: 22,
    assumed: Math.min(assumed, points),
    detail:
      points > 0
        ? `Measures add ${pts(points)} points: ${parts.join(', ')}.`
        : `Measures add nothing: ${total} measures with simple logic.`,
  };
}

function calculatedPart(signals: ModelSignals): ScorePart {
  const columns = signals.columns.calculated ?? 0;
  const tables = signals.tables.calculatedTables ?? 0;
  const groups = signals.calculationGroups ?? 0;
  const points = Math.min(6, (columns >= 20 ? 3 : columns > 0 ? 2 : 0) + (tables >= 1 ? 1 : 0) + (groups >= 1 ? 2 : 0));
  const facts: string[] = [];
  if (columns > 0) facts.push(`${columns} calculated ${plural(columns, 'column', 'columns')}`);
  if (tables > 0) facts.push(`${tables} calculated ${plural(tables, 'table', 'tables')}`);
  if (groups > 0) facts.push(`${groups} calculation ${plural(groups, 'group', 'groups')}`);
  return {
    key: 'calculated',
    label: 'Calculated objects',
    points,
    cap: 6,
    assumed: 0,
    detail:
      points > 0
        ? `Calculated objects add ${pts(points)} points: ${facts.join(', ')}.`
        : 'Calculated objects add nothing.',
  };
}

function securityPart(signals: ModelSignals): ScorePart {
  const { rls, ols } = signals.security;
  const points = Math.min(5, (rls === true ? 4 : 0) + (ols === true ? 1 : 0));
  const facts: string[] = [];
  if (rls === true) facts.push('row-level security applies per-user filters that limit cache sharing');
  if (ols === true) facts.push('object-level security is on');
  return {
    key: 'security',
    label: 'Security',
    points,
    cap: 5,
    assumed: 0,
    detail: points > 0 ? `Security adds ${pts(points)} points: ${facts.join(', ')}.` : 'Security adds nothing.',
  };
}

export function scoreSignals(signals: ModelSignals): ScoreBreakdown {
  const parts = [
    storagePart(signals),
    sizePart(signals),
    relationshipsPart(signals),
    measuresPart(signals),
    calculatedPart(signals),
    securityPart(signals),
  ];
  const raw = parts.reduce((sum, p) => sum + p.points, 0);
  // Snap float noise from the 0.2 and 0.25 steps before rounding, so a true x.5 always rounds up.
  const score = Math.min(100, Math.max(0, Math.round(roundTo(raw, 2))));

  const sizeUnknown = signals.largestTableRows === null && signals.modelSizeMb === null;
  const logicUnknown = signals.measureLogic === null;
  const unknowns: string[] = [];
  if (sizeUnknown) unknowns.push(UNKNOWN_SIZES);
  if (logicUnknown) unknowns.push(UNKNOWN_LOGIC);
  if (signals.security.rls === null) unknowns.push(UNKNOWN_RLS);

  return { parts, score, unknowns, sizeUnknown, logicUnknown };
}

function confidenceOf(signals: ModelSignals, unknowns: string[]): ModelProfile['confidence'] {
  if (signals.tables.total === 0) return 'low';
  if (unknowns.length === 0) return 'high';
  return unknowns.length === 1 ? 'medium' : 'low';
}

const SEVERITY_RANK: Record<RiskFlag['severity'], number> = { high: 0, warn: 1, info: 2 };

function riskFlagsOf(signals: ModelSignals, breakdown: ScoreBreakdown): RiskFlag[] {
  const flags: RiskFlag[] = [];
  const { directQuery, directLake } = signals.storage;
  const { total, manyToMany, bidirectional } = signals.relationships;
  const tables = tableCount(signals);
  const logic = signals.measureLogic;

  if (directQuery > 0) {
    const share = directQuery / tables;
    flags.push({
      code: 'directquery',
      severity: share >= 0.5 ? 'high' : 'warn',
      message: 'DirectQuery tables send queries to the data source, so cost and speed depend on that source.',
      evidence: `${directQuery} of ${tables} tables (${Math.round(share * 100)}%) use DirectQuery.`,
    });
  }
  if (directLake > 0) {
    flags.push({
      code: 'direct-lake-fallback',
      severity: 'info',
      message: 'Direct Lake tables can load cold data or fall back to DirectQuery, which makes some queries much slower.',
      evidence: `${directLake} Direct Lake ${plural(directLake, 'table', 'tables')}.`,
    });
  }
  if (manyToMany > 0) {
    flags.push({
      code: 'many-to-many',
      severity: 'warn',
      message: 'Many-to-many relationships can make a query join and scan far more rows than expected.',
      evidence: `${manyToMany} of ${total} relationships are many-to-many.`,
    });
  }
  if (bidirectional > 0) {
    flags.push({
      code: 'bidirectional',
      severity: bidirectional >= 3 ? 'warn' : 'info',
      message: 'Bidirectional filters widen the filter paths a query must evaluate.',
      evidence: `${bidirectional} of ${total} relationships filter in both directions.`,
    });
  }
  if (signals.columns.total >= WIDE_MODEL_COLUMNS) {
    flags.push({
      code: 'wide-model',
      severity: 'info',
      message: 'A model with many columns has more to scan and to hold in memory.',
      evidence: `${signals.columns.total} columns.`,
    });
  }
  if (signals.measures.total >= MANY_MEASURES_FLAG) {
    flags.push({
      code: 'many-measures',
      severity: 'info',
      message: 'Many measures mean many possible query shapes, so a few probes can miss the costly ones.',
      evidence: `${signals.measures.total} measures.`,
    });
  }
  if (signals.security.rls === true) {
    flags.push({
      code: 'rls',
      severity: 'info',
      message: 'Row-level security applies per-user filters, which limits cache sharing between users.',
      evidence: signals.security.ols === true ? 'Row-level and object-level security are defined.' : 'Row-level security is defined.',
    });
  }
  if (breakdown.sizeUnknown) {
    flags.push({
      code: 'size-unknown',
      severity: 'info',
      message: 'Table sizes could not be read, so the size part of the score is an assumption.',
      evidence: 'No row count and no model size were available.',
    });
  }
  if (breakdown.logicUnknown) {
    flags.push({
      code: 'logic-unknown',
      severity: 'info',
      message: 'Measure logic could not be inspected, so complexity may be underestimated; probe queries would measure it.',
      evidence: `${signals.measures.total} measures, expressions not readable.`,
    });
  }
  if (signals.aiReadiness.hasCustomInstructions === false) {
    flags.push({
      code: 'no-ai-instructions',
      severity: 'info',
      message: 'Without custom instructions the data agent explores more, which means more exploratory queries per question.',
      evidence:
        signals.aiReadiness.verifiedAnswers === null
          ? 'No custom instructions found.'
          : `No custom instructions found; ${signals.aiReadiness.verifiedAnswers} verified answers.`,
    });
  }
  if (logic && logic.iteratorsOverLargeTables >= 1) {
    flags.push({
      code: 'iterators',
      severity: 'warn',
      message: 'Iterators over large tables (such as SUMX or FILTER) evaluate row by row, the usual cause of costly queries.',
      evidence: `${logic.iteratorsOverLargeTables} ${plural(logic.iteratorsOverLargeTables, 'measure iterates', 'measures iterate')} over large tables.`,
    });
  }

  // Array.prototype.sort is stable, so the order above is kept within a severity.
  return flags.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

const MAX_RATIONALE = 6;
const MAX_CONTRIBUTORS = 3;

function rationaleOf(signals: ModelSignals, breakdown: ScoreBreakdown, confidence: ModelProfile['confidence']): string[] {
  const lead: string[] = [];
  const tail: string[] = [];

  if (signals.tables.total === 0) lead.push('No tables were reported, so the score says little about this model.');

  if (breakdown.unknowns.length > 0) {
    const assumes = breakdown.sizeUnknown || breakdown.logicUnknown;
    tail.push(
      `${sentence(joinWords(breakdown.unknowns))} could not be read, ${
        assumes ? 'so the score assumes moderate values and ' : 'so '
      }confidence is ${confidence}.`
    );
  }
  tail.push(`Score ${breakdown.score} of 100. It ranks models; what a query costs is measured, not read from this score.`);

  const budget = Math.min(MAX_CONTRIBUTORS, MAX_RATIONALE - lead.length - tail.length);
  const contributors = breakdown.parts
    .filter((p) => p.points > 0)
    .sort((a, b) => b.points - a.points)
    .slice(0, budget)
    .map((p) => p.detail);
  if (contributors.length === 0) contributors.push('No storage, size, relationship, measure or security factor adds points.');

  return [...lead, ...contributors, ...tail];
}

const formatCount = (value: number) => new Intl.NumberFormat('en-US').format(Math.round(value));
const rowsText = (rows: number) => (rows < 1_000_000 ? formatCount(rows) : `about ${compact.format(rows)}`);

/** What the app read about the model, in short plain sentences: the counterpart of the unknowns. */
function factsOf(signals: ModelSignals): string[] {
  const facts: string[] = [];
  const { storage, relationships, measures, columns } = signals;
  const tables = tableCount(signals);

  const sizes = [
    `${tables} ${plural(tables, 'table', 'tables')}`,
    `${columns.total} ${plural(columns.total, 'column', 'columns')}`,
    `${measures.total} ${plural(measures.total, 'measure', 'measures')}`,
    `${relationships.total} ${plural(relationships.total, 'relationship', 'relationships')}`,
  ];
  facts.push(`${sizes.join(', ')}.`);

  if (tables > 0) {
    const modes: string[] = [];
    if (storage.directQuery > 0) modes.push(`${storage.directQuery} DirectQuery`);
    if (storage.directLake > 0) modes.push(`${storage.directLake} Direct Lake`);
    if (storage.dual > 0) modes.push(`${storage.dual} Dual`);
    if (storage.import > 0 && modes.length > 0) modes.push(`${storage.import} Import`);
    facts.push(modes.length > 0 ? `Storage modes: ${modes.join(', ')}.` : 'Every table is in Import mode.');
  }

  if (signals.largestTableRows !== null) {
    const name = signals.largestTableName ? ` (${signals.largestTableName})` : '';
    const counted = signals.tablesCounted ?? null;
    const subject = counted !== null && counted < tables ? `The largest of the ${counted} counted tables` : 'The largest table';
    const all = signals.totalRows !== null && signals.totalRows > signals.largestTableRows ? `, ${rowsText(signals.totalRows)} rows in all` : '';
    facts.push(`${subject}${name} has ${rowsText(signals.largestTableRows)} rows${all}.`);
  }
  if (signals.modelSizeMb !== null) facts.push(`The model takes about ${formatMb(signals.modelSizeMb)} in memory.`);

  const logic = signals.measureLogic;
  if (logic !== null) {
    const found = LOGIC_RULES.filter((rule) => logic[rule.key] > 0).map((rule) => `${logic[rule.key]} ${rule.noun}`);
    facts.push(found.length > 0 ? `Measure expressions were read: ${joinWords(found.slice(0, 3))}.` : 'Measure expressions were read: no costly pattern found.');
  }

  const { rls, ols } = signals.security;
  if (rls !== null) {
    facts.push(
      rls
        ? ols === true
          ? 'Row-level and object-level security are defined.'
          : 'Row-level security is defined.'
        : 'Power BI reports no row-level security for this model.'
    );
  }

  if (signals.aiReadiness.hasCustomInstructions !== null) {
    const answers = signals.aiReadiness.verifiedAnswers;
    facts.push(
      signals.aiReadiness.hasCustomInstructions
        ? `Custom AI instructions are defined${answers ? `, with ${answers} verified ${plural(answers, 'answer', 'answers')}` : ''}.`
        : 'No custom AI instructions are defined.'
    );
  }

  return facts;
}

/** Why each unknown stayed unknown: the reason the reading gave, or the usual one. */
function whyUnknownOf(unknowns: string[], reasons: UnknownReasons): Record<string, string> {
  const why: Record<string, string> = {};
  for (const unknown of unknowns) {
    const reason = reasons[unknown] ?? DEFAULT_REASONS[unknown];
    if (reason) why[unknown] = reason;
  }
  return why;
}

/** Reasons the reading of a model gives for what it could not read, by the words the profile uses. */
export type UnknownReasons = Readonly<Record<string, string>>;

export function profileFromSignals(signals: ModelSignals, reasons: UnknownReasons = {}): ModelProfile {
  const breakdown = scoreSignals(signals);
  const confidence = confidenceOf(signals, breakdown.unknowns);

  return {
    version: 1,
    artifactId: signals.artifactId,
    modelName: signals.modelName,
    complexityScore: breakdown.score,
    confidence,
    facts: factsOf(signals),
    unknowns: breakdown.unknowns,
    whyUnknown: whyUnknownOf(breakdown.unknowns, reasons),
    riskFlags: riskFlagsOf(signals, breakdown),
    rationale: rationaleOf(signals, breakdown, confidence),
    evidenceLevel: 'L1',
    signals,
  };
}
