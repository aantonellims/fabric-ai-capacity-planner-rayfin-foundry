import type {
  ExecuteQueryInput,
  FabricSemanticModelTabularResponse,
  QueryTable,
  SemanticModelQueryResult,
} from '@microsoft/rayfin-connector-fabric-semanticmodel';
import { toQueryResult } from '@microsoft/rayfin-connector-fabric-semanticmodel';

import { getRayfinClient } from '@/lib/rayfin-client';

import { BaselineQueryError, diagnose, errorFromQueryResult, isAbortError } from './errors';
import { SOURCE_CONNECTORS } from './sources';
import type { BaselineSourceId, DaxExecutor, DaxTable } from './types';

/**
 * One entry of the typed `client.connectors` proxy, narrowed to the operation used here. The proxy is keyed
 * by the names in rayfin/rayfin.yml, so it cannot be indexed by a variable without this widening.
 */
type ExecuteQueryClient = {
  executeQuery(input: ExecuteQueryInput): Promise<FabricSemanticModelTabularResponse | SemanticModelQueryResult>;
};

function abortError(): Error {
  return new DOMException('The read was cancelled.', 'AbortError');
}

/** The connector takes no AbortSignal: stop waiting for it, the request itself runs to its end. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function notConnected(source: BaselineSourceId): BaselineQueryError {
  return new BaselineQueryError(diagnose(new Error('UNKNOWN_CONNECTOR'), source));
}

async function connectorFor(source: BaselineSourceId): Promise<ExecuteQueryClient> {
  const client = await getRayfinClient();
  const connectors = (client as { connectors?: unknown }).connectors;
  if (!connectors) throw notConnected(source);

  let connector: ExecuteQueryClient | undefined;
  try {
    connector = (connectors as Record<string, ExecuteQueryClient | undefined>)[SOURCE_CONNECTORS[source]];
  } catch {
    // The connectors proxy throws for a name the app has not configured.
    throw notConnected(source);
  }
  if (!connector) throw notConnected(source);
  return connector;
}

/** Rows keyed by the column names, which is how the rest of the library reads them. */
export function toDaxTable(table: QueryTable): DaxTable {
  const columns = table.columns.map((column) => column.name);
  const rows = table.rows.map((values) => {
    const row: Record<string, unknown> = {};
    columns.forEach((name, index) => {
      row[name] = values[index] ?? null;
    });
    return row;
  });
  return { columns, rows };
}

/**
 * Runs DAX through the Rayfin connector of a source (delegated: it runs as the signed-in user). A query the
 * model answers with an error, or a call that fails on the way, becomes a thrown BaselineQueryError that
 * already says what happened and what to do, without the raw payload.
 */
export function connectorExecutor(source: BaselineSourceId): DaxExecutor {
  return async (query, signal) => {
    if (signal?.aborted) throw abortError();

    let result: SemanticModelQueryResult;
    try {
      result = await raceAbort(
        connectorFor(source).then(async (connector) => toQueryResult(await connector.executeQuery({ query }))),
        signal
      );
    } catch (error) {
      if (isAbortError(error) || error instanceof BaselineQueryError) throw error;
      throw new BaselineQueryError(diagnose(error, source));
    }

    if (result.status === 'error') throw errorFromQueryResult(result.error, source);
    return toDaxTable(result.table);
  };
}
