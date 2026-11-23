/** The catalog of a model's names from the schema Fabric IQ returned: every table, column and measure, not a cut. */
import type { CatalogTable, ModelCatalog } from '../model-catalog';

import { tableRoles } from './outline';
import type { ParsedSchema } from './schema';

export function catalogFromSchema(schema: ParsedSchema): ModelCatalog {
  const measures = new Map(schema.tables.map((table) => [table.name, table.measures.map((m) => m.name)]));
  const tables: CatalogTable[] = tableRoles(schema).map((role) => ({
    name: role.name,
    kind: role.kind,
    columns: role.columns.map((c) => ({ name: c.name, type: c.type })),
    columnsComplete: schema.complete,
    measures: measures.get(role.name) ?? [],
    connections: role.connections,
    measureTable: role.measureTable,
  }));
  return { modelName: schema.modelName ?? 'Semantic model', tables, complete: schema.complete };
}
