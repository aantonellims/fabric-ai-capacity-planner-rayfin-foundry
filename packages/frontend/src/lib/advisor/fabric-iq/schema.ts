/**
 * Reads the answer of GetSemanticModelSchema.
 *
 * Verified live (six models plus the Capacity Metrics model):
 *   { "schema": { "Tables": [{ "Name", "Description"?, "Columns"?: [{ "Name", "Type", "FormatString"?, "Description"? }],
 *                              "Measures"?: [{ "Name", "Type", "DisplayFolder"?, "FormatString"?, "Description"? }] }],
 *                 "ActiveRelationships": [{ "PK": "'Items'[Unique key]", "FK": "'CU Detail'[Unique key]",
 *                                           "UnidirectionalFilter" | "BidirectionalFilter": "..." }],
 *                 "InactiveRelationships"?: [...], "CustomInstructions"?: "...", "VerifiedAnswers"?: [...] },
 *     "semanticModel": { "ArtifactId", "Name", ... } }
 * The schema carries no storage mode, no measure expression, no row count and no cardinality. The tool may
 * return an overview instead for a large model: anything that is not this shape is reported, never guessed.
 */
import { cleanName, cleanText, isRecord, pick, toCount, tryParseJson } from './json';

export interface ColumnRef {
  table: string;
  column: string;
}

export interface SchemaColumn {
  name: string;
  type: string;
}

export interface SchemaMeasure {
  name: string;
  type: string;
  format: string | null;
}

export interface SchemaTable {
  name: string;
  columns: SchemaColumn[];
  measures: SchemaMeasure[];
}

/** One active relationship. The FK side is the many side, the PK side the one side. */
export interface SchemaRelationship {
  many: ColumnRef;
  one: ColumnRef;
  bothDirections: boolean;
}

export interface ParsedSchema {
  /** From the answer's `semanticModel` block, when it holds a GUID. */
  modelId: string | null;
  modelName: string | null;
  /** The workspace in the model's portal link (`semanticModel.Url`), when it holds a GUID. */
  workspaceId: string | null;
  tables: SchemaTable[];
  relationships: SchemaRelationship[];
  /** Relationship entries that could not be read. */
  unreadRelationships: number;
  inactiveRelationships: number;
  /** False when the answer says it is an overview or was cut: lists may be incomplete and a missing field proves nothing. */
  complete: boolean;
  /** Null when the answer is not clearly the full schema. */
  hasCustomInstructions: boolean | null;
  verifiedAnswers: number | null;
}

export type SchemaParse =
  | { ok: true; schema: ParsedSchema }
  | { ok: false; reason: 'not-json' | 'no-tables' | 'no-details' };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKSPACE_IN_URL = /\/groups\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;

/** Power BI adds a hidden "RowNumber-<guid>" column to every table. It is not data. */
export function isRowNumberColumn(name: string): boolean {
  return /^RowNumber-/i.test(name);
}

/**
 * `'Table Name'[Column Name]`, as the schema writes relationship ends. A quote inside a table name is doubled
 * and so is a closing bracket inside a column name. An unquoted `Table[Column]` is read too.
 */
export function parseColumnRef(text: unknown): ColumnRef | null {
  if (typeof text !== 'string') return null;
  const source = text.trim();
  let table = '';
  let index = 0;

  if (source.startsWith("'")) {
    index = 1;
    for (; index < source.length; index++) {
      if (source[index] === "'") {
        if (source[index + 1] === "'") {
          table += "'";
          index++;
          continue;
        }
        break;
      }
      table += source[index];
    }
    if (source[index] !== "'") return null;
    index++;
  } else {
    const open = source.indexOf('[');
    if (open <= 0) return null;
    table = source.slice(0, open);
    index = open;
  }

  if (source[index] !== '[') return null;
  const close = source.lastIndexOf(']');
  if (close <= index) return null;
  const column = source.slice(index + 1, close).replace(/\]\]/g, ']');
  const cleanTable = cleanName(table);
  const cleanColumn = cleanName(column);
  return cleanTable === '' || cleanColumn === '' ? null : { table: cleanTable, column: cleanColumn };
}

function readColumns(node: unknown): SchemaColumn[] {
  if (!Array.isArray(node)) return [];
  const columns: SchemaColumn[] = [];
  for (const entry of node) {
    if (typeof entry === 'string') {
      const name = cleanName(entry);
      if (name !== '') columns.push({ name, type: 'Unknown' });
    } else if (isRecord(entry)) {
      const name = cleanName(pick(entry, 'Name'));
      if (name !== '') columns.push({ name, type: cleanText(pick(entry, 'Type'), 30) || 'Unknown' });
    }
  }
  return columns;
}

function readMeasures(node: unknown): SchemaMeasure[] {
  if (!Array.isArray(node)) return [];
  const measures: SchemaMeasure[] = [];
  for (const entry of node) {
    const record = isRecord(entry) ? entry : null;
    const name = cleanName(record ? pick(record, 'Name') : entry);
    if (name === '') continue;
    measures.push({
      name,
      type: cleanText(record ? pick(record, 'Type') : undefined, 30) || 'Unknown',
      format: cleanText(record ? pick(record, 'FormatString') : undefined, 60) || null,
    });
  }
  return measures;
}

function readRelationship(entry: unknown): SchemaRelationship | null {
  if (!isRecord(entry)) return null;
  const one = parseColumnRef(pick(entry, 'PK'));
  const many = parseColumnRef(pick(entry, 'FK'));
  if (!one || !many) return null;
  return { many, one, bothDirections: pick(entry, 'BidirectionalFilter') !== undefined };
}

function hasContent(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return value === true;
}

/** How many items a "verified answers" value holds, or null when it does not say. */
function itemCount(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (value === null || value === false) return 0;
  const count = toCount(value);
  if (count !== null) return count;
  if (isRecord(value)) {
    const list = Object.values(value).find(Array.isArray);
    return list ? list.length : Object.keys(value).length;
  }
  return typeof value === 'string' && value.trim() === '' ? 0 : null;
}

/**
 * The author's custom instructions and verified answers sit next to the tables in the schema, under names the
 * app does not control, so a key counts when its name contains "instruction" or "verified" (any case). A model
 * that set neither has no such key: that proves "none" only when the answer is the full schema.
 */
function readAiReadiness(containers: Record<string, unknown>[], complete: boolean) {
  let instructions: boolean | null = null;
  let verified: number | null = null;
  let verifiedKey = false;
  for (const container of containers) {
    for (const [key, value] of Object.entries(container)) {
      const name = key.toLowerCase();
      if (name.includes('instruction')) {
        instructions = (instructions ?? false) || hasContent(value);
      } else if (name.includes('verified')) {
        verifiedKey = true;
        const count = itemCount(value);
        if (count !== null) verified = Math.max(verified ?? 0, count);
      }
    }
  }
  if (complete) {
    instructions ??= false;
    if (!verifiedKey) verified = 0;
  }
  return { hasCustomInstructions: instructions, verifiedAnswers: verified };
}

/** A key that says the answer is an overview of a large model, or was cut. */
const PARTIAL_MARKER = /overview|truncat/i;

export function parseSchema(text: string): SchemaParse {
  const parsed = tryParseJson(text.replace(/^\uFEFF/, '').trim());
  if (!parsed.ok || !isRecord(parsed.value)) return { ok: false, reason: 'not-json' };
  const root = parsed.value;

  const schemaNode = pick(root, 'schema');
  const node = isRecord(schemaNode) ? schemaNode : root;
  const tablesNode = pick(node, 'Tables');
  if (!Array.isArray(tablesNode)) return { ok: false, reason: 'no-tables' };

  const tables: SchemaTable[] = [];
  let detailed = false;
  for (const entry of tablesNode) {
    if (!isRecord(entry)) continue;
    const name = cleanName(pick(entry, 'Name'));
    if (name === '') continue;
    const columns = pick(entry, 'Columns');
    const measures = pick(entry, 'Measures');
    if (Array.isArray(columns) || Array.isArray(measures)) detailed = true;
    tables.push({ name, columns: readColumns(columns), measures: readMeasures(measures) });
  }
  if (tables.length === 0) return { ok: false, reason: 'no-tables' };
  if (!detailed) return { ok: false, reason: 'no-details' };

  const relationships: SchemaRelationship[] = [];
  let unreadRelationships = 0;
  const active = pick(node, 'ActiveRelationships');
  if (Array.isArray(active)) {
    for (const entry of active) {
      const relationship = readRelationship(entry);
      if (relationship) relationships.push(relationship);
      else unreadRelationships++;
    }
  }
  const inactive = pick(node, 'InactiveRelationships');

  const model = pick(root, 'semanticModel');
  const modelRecord = isRecord(model) ? model : null;
  const modelId = modelRecord ? pick(modelRecord, 'ArtifactId') : undefined;
  const modelUrl = modelRecord ? pick(modelRecord, 'Url') : undefined;
  const workspaceId = typeof modelUrl === 'string' ? WORKSPACE_IN_URL.exec(modelUrl)?.[1] : undefined;

  const containers = [root, ...(node === root ? [] : [node]), ...(modelRecord ? [modelRecord] : [])];
  const complete = !containers.some((container) => Object.keys(container).some((key) => PARTIAL_MARKER.test(key)));
  const ai = readAiReadiness(containers, complete);

  return {
    ok: true,
    schema: {
      modelId: typeof modelId === 'string' && GUID.test(modelId) ? modelId : null,
      modelName: (modelRecord ? cleanText(pick(modelRecord, 'Name'), 200) : '') || null,
      workspaceId: workspaceId ? workspaceId.toLowerCase() : null,
      tables,
      relationships,
      unreadRelationships,
      inactiveRelationships: Array.isArray(inactive) ? inactive.length : 0,
      complete,
      hasCustomInstructions: ai.hasCustomInstructions,
      verifiedAnswers: ai.verifiedAnswers,
    },
  };
}
