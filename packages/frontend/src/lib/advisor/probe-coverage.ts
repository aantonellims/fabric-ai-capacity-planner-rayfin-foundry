/**
 * Whether a set of test queries spreads over the model the way real questions do: its main fact tables, its
 * dimensions, its measures, every kind of business question and every kind of calculation, at the complexity the
 * admin asked for. The targets come from the model (what it has) and from the number of queries (how much can be
 * spread), so a small model is never asked for what it cannot hold.
 *
 * Every gap is a sentence that says what to add. The same sentences are the reasons the app sends the advisor back to
 * write a better plan, and the lines the admin reads on the plan card.
 */
import { COMPLEXITIES, type Complexity, type ComplexityMix } from './contracts';
import { CALC_LABEL, SHAPE_LABEL, type Calc, type DaxShape, type Shape } from './dax-shape';
import { isDateColumn, type CatalogColumn, type CatalogIndex } from './model-catalog';

/** The share of the queries any one dimension may be in before the plan is said to lean on it, in percent. */
export const MAX_DIMENSION_SHARE_PCT = 60;
/** The share of the queries that use a model measure, at least, when the model has several, in percent. */
export const MIN_MEASURE_SHARE_PCT = 60;

export interface PlannedQuery {
  id: string;
  shape: DaxShape;
}

export interface Coverage {
  /** False when the model's names were not known: nothing could be checked. */
  checked: boolean;
  facts: { main: string[]; touched: string[] };
  dimensions: { used: string[]; total: number; target: number; crowded: { name: string; sharePct: number } | null };
  measures: { used: string[]; total: number; target: number; sharePct: number };
  shapes: { covered: Shape[]; available: Shape[]; target: number };
  calcs: { covered: Calc[]; available: Calc[]; target: number };
  mix: { asked: ComplexityMix | null; queries: Record<Complexity, number> };
  /** What to add, most important first. Empty when the plan meets every target. */
  gaps: string[];
  /** The share of the checks the plan meets, 0 to 100, partial credit for the ones it half meets. */
  score: number;
}

const NUMERIC_TYPE = /int|dec|doub|float|num|currency|money|fixed/i;
const isNumeric = (column: CatalogColumn) => NUMERIC_TYPE.test(column.type);

/** The shapes in the order the advisor is asked to add them. */
const SHAPE_PRIORITY: readonly Shape[] = ['slice', 'ranking', 'time-comparison', 'trend', 'ratio', 'cross-slice', 'filtered', 'total'];
const CALC_PRIORITY: readonly Calc[] = ['measure', 'sum', 'average', 'count', 'distinct-count', 'extreme'];

const quote = (names: string[], limit = 4) => {
  const shown = names
    .slice(0, limit)
    .map((n) => `"${n}"`)
    .join(', ');
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
};

function availableShapes(index: CatalogIndex): Shape[] {
  const groupable = index.catalog.tables.filter((t) => t.columns.length > 0);
  const numeric = index.catalog.tables.reduce((sum, t) => sum + t.columns.filter(isNumeric).length, 0);
  const available: Shape[] = ['total', 'ranking', 'filtered'];
  if (groupable.length >= 1) available.push('slice');
  if (groupable.length >= 2) available.push('cross-slice');
  if (index.hasDates) available.push('trend', 'time-comparison');
  if (index.measureNames.length >= 1 || numeric >= 2) available.push('ratio');
  return available;
}

function availableCalcs(index: CatalogIndex): Calc[] {
  const columns = index.catalog.tables.flatMap((t) => t.columns);
  const numeric = columns.some(isNumeric);
  const available: Calc[] = ['count', 'distinct-count'];
  if (index.measureNames.length >= 1) available.push('measure');
  if (numeric) available.push('sum', 'average');
  if (numeric || columns.some(isDateColumn)) available.push('extreme');
  return available;
}

const asShare = (count: number, total: number) => (total > 0 ? Math.round((count / total) * 100) : 0);
const part = (have: number, need: number) => (need <= 0 ? 1 : Math.min(1, have / need));

/** What the model can hold and how much of it `queries` test queries can spread over. */
export function coverageTargets(index: CatalogIndex, queries: number) {
  const dimensionTarget = Math.min(index.dimensions.length, 8, Math.max(3, Math.ceil(queries / 6)));
  const measureTarget = index.measureNames.length === 0 ? 0 : Math.min(index.measureNames.length, 20, Math.max(3, Math.ceil(queries / 4)));
  const shapes = availableShapes(index);
  const calcs = availableCalcs(index);
  return {
    mainFacts: index.mainFacts.map((t) => t.name),
    dimensions: dimensionTarget,
    measures: measureTarget,
    shapes: Math.min(shapes.length, queries >= 20 ? 7 : queries >= 12 ? 6 : 4),
    calcs: Math.min(calcs.length, queries >= 20 ? 5 : queries >= 12 ? 4 : 3),
    availableShapes: shapes,
    availableCalcs: calcs,
  };
}

/**
 * How well `patterns` spread over the model. `queries` is the number of test queries the plan runs and `asked` the
 * complexity mix the admin chose (null when none was asked for). Without the model's catalog there is nothing to
 * check against, and the result says so.
 */
export function coverageOf(patterns: readonly PlannedQuery[], index: CatalogIndex | null, queries: number, asked: ComplexityMix | null): Coverage {
  const mixQueries: Record<Complexity, number> = { simple: 0, medium: 0, complex: 0 };
  for (const p of patterns) mixQueries[p.shape.complexity] += 1;

  const gaps: string[] = [];
  // The complexity the admin asked for. It needs no catalog: the class comes from the query alone.
  if (asked) {
    const absent = COMPLEXITIES.filter((c) => asked[c] > 0 && mixQueries[c] === 0);
    if (absent.length > 0) {
      gaps.push(`No ${absent.join(' or ')} query, though the mix asks for ${absent.map((c) => `${asked[c]}% ${c}`).join(' and ')}: write ${absent.length === 1 ? 'one' : 'some'} (a simple query names one or two tables and no time intelligence, ranking or distinct count; a complex one crosses three or more tables or combines time intelligence, ranking, distinct counts or many result columns).`);
    }
    for (const c of COMPLEXITIES) {
      const room = Math.max(1, Math.round((queries * asked[c]) / 100));
      if (asked[c] > 0 && mixQueries[c] > room) {
        gaps.push(`${mixQueries[c]} ${c} queries are too many for ${asked[c]}% of ${queries} test queries (at most ${room}): replace ${mixQueries[c] - room} of them with queries of another class.`);
      }
    }
  }

  if (!index) {
    return {
      checked: false,
      facts: { main: [], touched: [] },
      dimensions: { used: [], total: 0, target: 0, crowded: null },
      measures: { used: [], total: 0, target: 0, sharePct: 0 },
      shapes: { covered: [], available: [], target: 0 },
      calcs: { covered: [], available: [], target: 0 },
      mix: { asked, queries: mixQueries },
      gaps,
      score: 0,
    };
  }

  const targets = coverageTargets(index, queries);
  const total = patterns.length;

  // Facts.
  const touched = new Set(patterns.flatMap((p) => p.shape.facts));
  const mainFacts = targets.mainFacts;
  const missingFacts = mainFacts.filter((name) => !touched.has(name));
  if (missingFacts.length > 0) {
    gaps.push(`Fact table${missingFacts.length === 1 ? '' : 's'} ${quote(missingFacts)} ${missingFacts.length === 1 ? 'is' : 'are'} not reached: name a column of each, or use a measure that lives in it, in some query (for example a count, a sum or an average over it).`);
  }

  // Dimensions.
  const dimensionUses = new Map<string, number>();
  for (const p of patterns) for (const name of new Set(p.shape.dimensions)) dimensionUses.set(name, (dimensionUses.get(name) ?? 0) + 1);
  const usedDimensions = [...dimensionUses.keys()];
  const unusedDimensions = index.dimensions.map((t) => t.name).filter((name) => !dimensionUses.has(name));
  if (usedDimensions.length < targets.dimensions) {
    gaps.push(`Only ${usedDimensions.length} dimension table${usedDimensions.length === 1 ? ' is' : 's are'} used (at least ${targets.dimensions} for ${queries} test queries): also group or filter by ${quote(unusedDimensions, 3)}.`);
  }
  let crowded: Coverage['dimensions']['crowded'] = null;
  if (index.dimensions.length >= 3 && total >= 6) {
    const [name, uses] = [...dimensionUses.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
    const sharePct = asShare(uses, total);
    if (sharePct > MAX_DIMENSION_SHARE_PCT) {
      crowded = { name, sharePct };
      // With every other dimension already used somewhere, the advice names the ones used least rather than an empty list.
      const others = unusedDimensions.length > 0 ? unusedDimensions : [...dimensionUses.entries()].filter(([other]) => other !== name).sort((a, b) => a[1] - b[1]).map(([other]) => other);
      gaps.push(`"${name}" is in ${uses} of ${total} queries (${sharePct}%): lean less on it, and use other dimensions${others.length > 0 ? ` (${quote(others, 3)})` : ''} in some.`);
    }
  }

  // Measures.
  const measureUses = new Set(patterns.flatMap((p) => p.shape.measures));
  const withMeasure = patterns.filter((p) => p.shape.measures.length > 0).length;
  const measureShare = asShare(withMeasure, total);
  if (index.measureNames.length > 0) {
    if (measureUses.size < targets.measures) {
      const unused = index.measureNames.filter((name) => !measureUses.has(name));
      gaps.push(`Only ${measureUses.size} of the model's ${index.measureNames.length} measures ${measureUses.size === 1 ? 'is' : 'are'} used (at least ${targets.measures}): also use ${quote(unused, 4)}.`);
    }
    if (index.measureNames.length >= 3 && measureShare < MIN_MEASURE_SHARE_PCT) {
      gaps.push(`Only ${withMeasure} of ${total} queries use a measure of the model (${measureShare}%; at least ${MIN_MEASURE_SHARE_PCT}%): users ask in terms of its measures, so most queries should call them.`);
    }
  }

  // Kinds of question.
  const shapesCovered = new Set(patterns.flatMap((p) => p.shape.shapes));
  const coveredShapes = targets.availableShapes.filter((s) => shapesCovered.has(s));
  if (coveredShapes.length < targets.shapes) {
    const need = targets.shapes - coveredShapes.length;
    const missing = SHAPE_PRIORITY.filter((s) => targets.availableShapes.includes(s) && !shapesCovered.has(s)).slice(0, need);
    gaps.push(`Only ${coveredShapes.length} kinds of question are asked (at least ${targets.shapes}): add ${missing.map((s) => SHAPE_LABEL[s].toLowerCase()).join(', ')}.`);
  }

  // Kinds of calculation.
  const calcsCovered = new Set(patterns.flatMap((p) => p.shape.calcs));
  const coveredCalcs = targets.availableCalcs.filter((c) => calcsCovered.has(c));
  if (coveredCalcs.length < targets.calcs) {
    const need = targets.calcs - coveredCalcs.length;
    const missing = CALC_PRIORITY.filter((c) => targets.availableCalcs.includes(c) && !calcsCovered.has(c)).slice(0, need);
    gaps.push(`Only ${coveredCalcs.length} kinds of calculation are made (at least ${targets.calcs}): add ${missing.map((c) => CALC_LABEL[c].toLowerCase()).join(', ')}.`);
  }

  const mixOk = !asked || COMPLEXITIES.every((c) => asked[c] <= 0 || mixQueries[c] > 0);
  const score =
    100 *
    (0.2 * part(mainFacts.length - missingFacts.length, mainFacts.length) +
      0.2 * part(usedDimensions.length, targets.dimensions) +
      0.2 * part(measureUses.size, targets.measures) +
      0.2 * part(coveredShapes.length, targets.shapes) +
      0.1 * part(coveredCalcs.length, targets.calcs) +
      0.1 * (mixOk ? 1 : 0));

  return {
    checked: true,
    facts: { main: mainFacts, touched: mainFacts.filter((name) => touched.has(name)) },
    dimensions: { used: usedDimensions, total: index.dimensions.length, target: targets.dimensions, crowded },
    measures: { used: [...measureUses], total: index.measureNames.length, target: targets.measures, sharePct: measureShare },
    shapes: { covered: coveredShapes, available: targets.availableShapes, target: targets.shapes },
    calcs: { covered: coveredCalcs, available: targets.availableCalcs, target: targets.calcs },
    mix: { asked, queries: mixQueries },
    gaps,
    score: Math.round(score),
  };
}
