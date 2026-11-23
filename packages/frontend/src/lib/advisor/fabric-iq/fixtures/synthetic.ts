/** Builders for the answers of Fabric IQ in the shapes verified live, for the specs that need a model the captures do not have. */

export interface SyntheticTable {
  name: string;
  /** A column name, or [name, type]. The default type is Text. */
  columns?: (string | [name: string, type: string])[];
  /** A measure name, or [name, format string]. */
  measures?: (string | [name: string, format: string])[];
}

export interface SyntheticRelationship {
  many: [table: string, column: string];
  one: [table: string, column: string];
  both?: boolean;
}

export interface SyntheticSchema {
  tables: SyntheticTable[];
  relationships?: SyntheticRelationship[];
  inactiveRelationships?: number;
  modelName?: string;
  modelId?: string;
  /** Extra keys next to Tables, for example CustomInstructions. */
  schemaExtras?: Record<string, unknown>;
  /** Extra top-level keys next to `schema`. */
  topExtras?: Record<string, unknown>;
}

const quote = (name: string) => `'${name.replace(/'/g, "''")}'`;
const ref = ([table, column]: [string, string]) => `${quote(table)}[${column.replace(/\]/g, ']]')}]`;

export const MODEL_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

export function schemaText(input: SyntheticSchema): string {
  const tables = input.tables.map((table) => ({
    Name: table.name,
    ...(table.columns
      ? {
          Columns: table.columns.map((column) =>
            typeof column === 'string' ? { Name: column, Type: 'Text' } : { Name: column[0], Type: column[1] }
          ),
        }
      : {}),
    ...(table.measures
      ? {
          Measures: table.measures.map((measure) =>
            typeof measure === 'string'
              ? { Name: measure, Type: 'Double' }
              : { Name: measure[0], Type: 'Double', FormatString: measure[1] }
          ),
        }
      : {}),
  }));
  const relationships = (input.relationships ?? []).map((relationship) => ({
    PK: ref(relationship.one),
    FK: ref(relationship.many),
    ...(relationship.both
      ? { BidirectionalFilter: `${quote(relationship.one[0])} and ${quote(relationship.many[0])} filter each other` }
      : { UnidirectionalFilter: `${quote(relationship.one[0])} filters ${quote(relationship.many[0])}` }),
  }));
  const inactive = Array.from({ length: input.inactiveRelationships ?? 0 }, (_, index) => ({
    PK: ref(['Inactive', `K${index}`]),
    FK: ref(['Inactive', `F${index}`]),
    UnidirectionalFilter: "'Inactive' filters 'Inactive'",
  }));
  return JSON.stringify({
    schema: {
      Tables: tables,
      ActiveRelationships: relationships,
      ...(inactive.length > 0 ? { InactiveRelationships: inactive } : {}),
      ...input.schemaExtras,
    },
    semanticModel: { ArtifactId: input.modelId ?? MODEL_ID, Name: input.modelName ?? 'Synthetic model', Description: 'x' },
    ...input.topExtras,
  });
}

/** One answer part of the metadata queries, in the shape the tool returns it. */
function part(columns: Record<string, number | string | null>): string {
  return JSON.stringify({
    executionResult: {
      tables: [{ columns: Object.keys(columns).map((name) => ({ name, type: 'Int64' })), rows: [Object.values(columns)] }],
    },
    semanticModel: { ArtifactId: MODEL_ID, Name: 'Synthetic model' },
  });
}

export interface SyntheticMetadata {
  storage?: { tables: number; import?: number; directQuery?: number; dual?: number; directLake?: number; calcTables?: number; calcGroups?: number };
  relationships?: { relationships: number; manyToMany?: number; bidirectional?: number; inactive?: number };
  objects?: { columns: number; calculatedColumns?: number; measures: number; measuresWithExpression?: number };
  /** The answer of the measure logic query: the fourth query of the call. */
  logic?: {
    readableMeasures: number;
    iteratorsOverLargeTables?: number;
    distinctCounts?: number;
    nestedCalculate?: number;
    timeIntelligence?: number;
    topNOrRank?: number;
    dynamicSegmentation?: number;
  };
}

/** The answer to the metadata queries: one JSON document per line. A group that is left out is left out of the answer. */
export function metadataText(input: SyntheticMetadata): string {
  const lines: string[] = [];
  if (input.storage) {
    const s = input.storage;
    lines.push(
      part({
        tables: s.tables,
        import: s.import ?? 0,
        directQuery: s.directQuery ?? 0,
        dual: s.dual ?? 0,
        directLake: s.directLake ?? 0,
        calcTables: s.calcTables ?? 0,
        calcGroups: s.calcGroups ?? 0,
      })
    );
  }
  if (input.relationships) {
    const r = input.relationships;
    lines.push(
      part({
        relationships: r.relationships,
        manyToMany: r.manyToMany ?? 0,
        bidirectional: r.bidirectional ?? 0,
        inactive: r.inactive ?? 0,
      })
    );
  }
  if (input.objects) {
    const o = input.objects;
    lines.push(
      part({
        columns: o.columns,
        calculatedColumns: o.calculatedColumns ?? 0,
        measures: o.measures,
        measuresWithExpression: o.measuresWithExpression ?? 0,
      })
    );
  }
  if (input.logic) {
    const l = input.logic;
    lines.push(
      part({
        readableMeasures: l.readableMeasures,
        iteratorsOverLargeTables: l.iteratorsOverLargeTables ?? 0,
        distinctCounts: l.distinctCounts ?? 0,
        nestedCalculate: l.nestedCalculate ?? 0,
        timeIntelligence: l.timeIntelligence ?? 0,
        topNOrRank: l.topNOrRank ?? 0,
        dynamicSegmentation: l.dynamicSegmentation ?? 0,
      })
    );
  }
  return lines.join('\n');
}

/** What the bridge answers for a query when it is asked for summaries only. */
export const summaryText = (rows: number, columns: string[]) => JSON.stringify({ rows, columns });

/**
 * Text the server adds after the answer of a query whose VARs sat directly under EVALUATE: static-analysis advice on
 * the DAX, not JSON. Verbatim from a live answer of the measure logic query, which since then uses DEFINE and
 * is no longer given any, but the answer of any other query can be.
 */
export const SUGGESTIONS_BLOCK =
  '[DAX query suggestions]\r\nThe query above executed successfully. Static analysis of the DAX found the following optional improvements:\r\n\r\n' +
  '1. Observation: Query (1, 10) VAR declarations are placed directly under EVALUATE. This mixes variable definitions with the evaluated expression and makes the query harder to read.\r\n' +
  '   Suggestion: Hoist the VAR declarations into a top-level DEFINE block so EVALUATE contains only the final table expression.\r\n\r\n' +
  "These are DAX authoring notes about query style. They do not affect the results returned above and are not needed to answer the user's data question.\r\n";

/** A model with `count` fact tables of `columns` attribute columns each, a table of measures, and a calendar every fact relates to. */
export function wideModel(count: number, columns: number, measures: number): SyntheticSchema {
  const measureTable: SyntheticTable = {
    name: 'Measures',
    measures: Array.from({ length: measures }, (_, index) => `Measure ${index + 1}`),
  };
  const calendar: SyntheticTable = { name: 'Calendar', columns: [['Date', 'DateTime'], 'Year', 'Month', ['Date Key', 'Integer']] };
  const facts = Array.from({ length: count }, (_, index): SyntheticTable => {
    const attributes = Array.from({ length: columns }, (_unused, column) => `Attribute ${column + 1}`);
    return { name: `Fact ${index + 1}`, columns: [['Date Key', 'Integer'], ...attributes] };
  });
  const relationships = facts.map((fact): SyntheticRelationship => ({ many: [fact.name, 'Date Key'], one: ['Calendar', 'Date Key'] }));
  return { tables: [measureTable, calendar, ...facts], relationships };
}
