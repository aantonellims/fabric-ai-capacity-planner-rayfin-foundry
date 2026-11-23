/**
 * ModelSignals from what the app could read: the schema and the metadata queries. Never from a guess:
 * what could not be read is null, or (for the counts the contract wants as numbers) zero with a note and
 * an "unknown" on the profile that says so.
 */
import type { ModelSignals } from '../contracts';

import type { ModelMetadata } from './metadata';
import { countLargeFacts, countMeasures, countVisibleColumns } from './outline';
import type { RowCounts } from './rows';
import type { ParsedSchema } from './schema';

const MAX_COUNT = 100_000;
const cap = (value: number) => Math.min(MAX_COUNT, Math.max(0, Math.round(value)));

/** The counts stand for the model only when at least this share of its measures could be read. */
const MIN_READABLE_SHARE = 0.5;

/** A fact that could not be read, in the words the profile uses for its unknowns. */
export interface UnreadFact {
  unknown: string;
  sentence: string;
}

export interface BuiltSignals {
  signals: ModelSignals;
  unread: UnreadFact[];
}

/** The one storage mode every table is in, when the counts say so. */
export function uniformStorageMode(metadata: ModelMetadata): string | null {
  const storage = metadata.storage;
  if (!storage || storage.tables === 0) return null;
  if (storage.import === storage.tables) return 'Import';
  if (storage.directQuery === storage.tables) return 'DirectQuery';
  if (storage.dual === storage.tables) return 'Dual';
  if (storage.directLake === storage.tables) return 'Direct Lake';
  return null;
}

interface LogicReading {
  measureLogic: ModelSignals['measureLogic'];
  note: string | null;
  unread: UnreadFact | null;
}

/**
 * The measure logic counts of the model, or null (unknown) with the reason: the query did not answer, the
 * expressions are not readable (a model the caller does not own), or too few of them are to stand for the model.
 */
function readLogic(metadata: ModelMetadata, totalMeasures: number): LogicReading {
  const { logic, objects } = metadata;
  if (logic === null) {
    const note =
      objects && objects.measuresWithExpression > 0
        ? `${objects.measuresWithExpression} of ${objects.measures} measure expressions are readable, but their logic could not be counted: measure logic stays unknown.`
        : null;
    return { measureLogic: null, note, unread: null };
  }
  const readable = logic.readableMeasures;
  if (readable === 0) {
    return { measureLogic: null, note: 'The measure expressions cannot be read with the access the app has: measure logic stays unknown.', unread: null };
  }
  const total = Math.max(totalMeasures, readable);
  if (readable < total * MIN_READABLE_SHARE) {
    return {
      measureLogic: null,
      note: `Only ${readable} of ${total} measure expressions are readable, too few to count their logic: measure logic stays unknown.`,
      unread: null,
    };
  }
  const partial = readable < total;
  return {
    measureLogic: {
      iteratorsOverLargeTables: cap(logic.iteratorsOverLargeTables),
      distinctCounts: cap(logic.distinctCounts),
      nestedCalculate: cap(logic.nestedCalculate),
      timeIntelligence: cap(logic.timeIntelligence),
      topNOrRank: cap(logic.topNOrRank),
      dynamicSegmentation: cap(logic.dynamicSegmentation),
    },
    note: `Measure logic was counted from ${partial ? `${readable} of ${total}` : `all ${total}`} measure expressions (counts only: no expression text leaves the model).`,
    unread: partial
      ? { unknown: 'some measure logic', sentence: `Only ${readable} of ${total} measure expressions could be read, so the logic counts may be low.` }
      : null,
  };
}

export function buildSignals(
  artifactId: string,
  schema: ParsedSchema,
  metadata: ModelMetadata,
  rows: RowCounts | null = null,
  rls: boolean | null = null
): BuiltSignals {
  const { storage, relationships, objects } = metadata;
  const schemaMeasures = countMeasures(schema);
  const unread: UnreadFact[] = [];
  const notes: string[] = [];

  if (metadata.summaryOnly) {
    notes.push('The metadata queries came back as row counts only (the Fabric IQ caller was summary-only), so no counts could be read.');
  }
  if (!storage) {
    unread.push({
      unknown: 'storage modes',
      sentence: 'Storage modes could not be read, so the score counts no DirectQuery, Dual or Direct Lake tables.',
    });
    notes.push('Storage modes could not be read.');
  }
  if (!relationships) {
    unread.push({
      unknown: 'many-to-many relationships',
      sentence: 'Relationship cardinality could not be read, so no many-to-many relationships are counted.',
    });
    notes.push('Relationship cardinality could not be read: many-to-many relationships are counted as zero.');
  }
  if (!objects) notes.push('Column and measure counts come from the schema, which leaves out hidden objects.');

  const hidden: string[] = [];
  if (storage && storage.tables > schema.tables.length) hidden.push(`${schema.tables.length} of ${storage.tables} tables`);
  if (objects && objects.measures > schemaMeasures) hidden.push(`${schemaMeasures} of ${objects.measures} measures`);
  if (hidden.length > 0) notes.push(`The outline covers the visible objects the schema lists: ${hidden.join(', ')}.`);

  const logicReading = readLogic(metadata, objects?.measures ?? schemaMeasures);
  if (logicReading.note) notes.push(logicReading.note);
  if (logicReading.unread) unread.push(logicReading.unread);
  if (!schema.complete) notes.push('The schema came back as an overview: table and column lists may be incomplete.');
  if (schema.unreadRelationships > 0) notes.push(`${schema.unreadRelationships} relationships in the schema could not be read.`);

  const tableTotal = cap(storage?.tables ?? schema.tables.length);
  if (rows && rows.counted < tableTotal) {
    notes.push(`Rows were counted for ${rows.counted} of ${tableTotal} tables: the others are DirectQuery, hold only measures or did not answer.`);
  }

  const schemaBidirectional = schema.relationships.filter((relationship) => relationship.bothDirections).length;
  const schemaRelationships = schema.relationships.length + schema.inactiveRelationships + schema.unreadRelationships;

  const signals: ModelSignals = {
    artifactId,
    modelName: schema.modelName ?? 'Semantic model',
    storage: {
      import: cap(storage?.import ?? 0),
      directQuery: cap(storage?.directQuery ?? 0),
      dual: cap(storage?.dual ?? 0),
      directLake: cap(storage?.directLake ?? 0),
    },
    tables: {
      total: tableTotal,
      facts: cap(countLargeFacts(schema)),
      calculatedTables: storage ? cap(storage.calculatedTables) : null,
    },
    columns: {
      total: cap(objects?.columns ?? countVisibleColumns(schema)),
      calculated: objects ? cap(objects.calculatedColumns) : null,
    },
    largestTableRows: rows ? rows.largest.rows : null,
    largestTableName: rows ? rows.largest.name : null,
    totalRows: rows ? rows.total : null,
    tablesCounted: rows ? cap(rows.counted) : null,
    modelSizeMb: null,
    relationships: {
      total: cap(relationships?.total ?? schemaRelationships),
      manyToMany: cap(relationships?.manyToMany ?? 0),
      bidirectional: cap(relationships?.bidirectional ?? schemaBidirectional),
    },
    measures: { total: cap(objects?.measures ?? schemaMeasures) },
    measureLogic: logicReading.measureLogic,
    calculationGroups: storage ? cap(storage.calculationGroups) : null,
    security: { rls, ols: null },
    aiReadiness: {
      hasCustomInstructions: schema.hasCustomInstructions,
      verifiedAnswers: schema.verifiedAnswers === null ? null : cap(schema.verifiedAnswers),
    },
    notes: notes.slice(0, 8).map((note) => (note.length > 240 ? `${note.slice(0, 239)}…` : note)),
  };

  return { signals, unread };
}
