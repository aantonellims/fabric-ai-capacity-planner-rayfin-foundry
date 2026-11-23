import { modelLabel } from './sources';
import type { BaselineFailure, BaselineSourceId } from './types';

type FailureKind = 'unavailable' | 'no-permission' | 'error';

interface Diagnosis {
  kind: FailureKind;
  message: string;
  remedy: string | null;
}

/** A failed query, already explained for the admin. Never carries the raw payload of the failure. */
export class BaselineQueryError extends Error {
  readonly kind: FailureKind;
  readonly remedy: string | null;

  constructor(diagnosis: Diagnosis, options?: { cause?: unknown }) {
    super(diagnosis.message, options);
    this.name = 'BaselineQueryError';
    this.kind = diagnosis.kind;
    this.remedy = diagnosis.remedy;
  }
}

/** The error half of a connector result (`status: 'error'`). Only the fields that are read. */
export interface ConnectorQueryError {
  category?: string;
  message?: string;
  code?: string;
  details?: string;
  recoveryHint?: string;
}

export const CREDENTIAL_REMEDY =
  "Sign in again to the model's data source: Fabric > the model's Settings > Data source credentials, then refresh it.";

const CREDENTIAL =
  /3242524690|aadsts700082|dmts_oauthtokenrefresh|oauth ?token ?refresh|refresh token|data ?source credentials?|invalid_grant/;
const PERMISSION =
  /unauthori[sz]ed|forbidden|not authori[sz]ed|powerbinotauthorized|access denied|insufficient (privileges|permissions?)|(do(es)? not|don't|doesn't) have (access|permission)|no permission|permission denied/;
const PAUSED = /capacity (is |was )?(paused|suspended|not active|not running)|capacitynotactive|capacity.{0,30}(paused|suspended)/;
const UNREACHABLE =
  /failed to fetch|networkerror|network error|timed? ?out|timeout|econnreset|enotfound|econnrefused|socket hang up|service unavailable|bad gateway|gateway timeout|too many requests/;
// The first four are what the client library throws for a name its own configuration lacks; the last two are the answer of the deployed app (HTTP 404) to a connector rayfin.yml does not declare.
const NO_CONNECTOR =
  /unknown_connector|no connector named|has no "?connectors"?|was accessed but has no configuration|connector_not_found|is not declared in this project/;
// The capacity that hosts the model is over its limits (throttled): Fabric refuses its interactive operations until the backlog clears.
const OVER_LIMITS = /3238789217|exceeded its limits|compute capacity has exceeded|capacity.{0,40}(throttl|over (its )?limits?)/;
// The engine could not open the model at all (read on 2026-11-16, after a throttled capacity had cleared): not a lapsed sign-in.
const NOT_OPENED = /failed to open the msolap connection/;
// The generic answer a model gives when its own data source fails, with no detail we can act on.
const GENERIC_ENGINE_FAILURE = /failed to execute the dax query|datasetexecutequerieserror/;

function textOf(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number) => {
    if (value === null || value === undefined || depth > 3) return;
    if (typeof value === 'string' || typeof value === 'number') {
      parts.push(String(value));
      return;
    }
    if (typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of [
      'message',
      'code',
      'details',
      'recoveryHint',
      'subErrorCode',
      'errorCode',
      'serverErrorCode',
      'name',
      'cause',
      'workload',
      'error',
    ]) {
      visit(record[key], depth + 1);
    }
  };
  visit(error, 0);
  return parts.join(' ').toLowerCase();
}

function statusOf(error: unknown): number | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    for (const key of ['status', 'statusCode', 'httpStatus', 'code']) {
      const value = record[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      // A failed call can carry its HTTP status as a three-digit code.
      if (typeof value === 'string' && /^\d{3}$/.test(value)) return Number(value);
    }
    current = record.cause;
  }
  return null;
}

function categoryOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const category = (error as Record<string, unknown>).category;
  return typeof category === 'string' ? category : null;
}

/** True for what `AbortSignal` rejections look like, including DOMException. */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/** Turns anything a connector or a model can throw into a user-safe explanation. */
export function diagnose(error: unknown, source: BaselineSourceId): Diagnosis {
  const model = modelLabel(source);
  const Model = model.charAt(0).toUpperCase() + model.slice(1);

  if (isAbortError(error)) {
    return { kind: 'error', message: 'The read was cancelled.', remedy: null };
  }
  if (error instanceof BaselineQueryError) {
    return { kind: error.kind, message: error.message, remedy: error.remedy };
  }

  const text = textOf(error);
  const status = statusOf(error);
  const category = categoryOf(error);

  // Said before the generic engine failure, which has the same code: a throttled capacity is not an expired sign-in.
  if (OVER_LIMITS.test(text)) {
    return {
      kind: 'unavailable',
      message: `The capacity that hosts ${model} is over its limits (throttled), so Fabric refused the read.`,
      remedy:
        'Wait a few minutes and try again: a throttled capacity recovers on its own as its backlog clears. If it keeps happening, the model needs a capacity with more room.',
    };
  }
  if (NOT_OPENED.test(text)) {
    return {
      kind: 'unavailable',
      message: `Fabric could not open ${model} to read it.`,
      remedy: 'Try again in a few minutes: the model may be loading again, or its capacity may be busy. If it keeps failing, refresh the model in Fabric.',
    };
  }
  if (CREDENTIAL.test(text)) {
    return {
      kind: 'unavailable',
      message: `${Model} cannot read its data: the sign-in to its data source has expired.`,
      remedy: CREDENTIAL_REMEDY,
    };
  }
  if (status === 401) {
    return {
      kind: 'no-permission',
      message: `Your sign-in was not accepted by ${model}.`,
      remedy: 'Sign out of the app and sign in again. If it keeps failing, ask the owner of the model for Build permission on it.',
    };
  }
  if (status === 403 || PERMISSION.test(text)) {
    return {
      kind: 'no-permission',
      message: `You do not have permission to query ${model}.`,
      remedy: 'Ask the owner of the model for Build permission on it, and access to its workspace.',
    };
  }
  if (PAUSED.test(text)) {
    return {
      kind: 'unavailable',
      message: `The capacity that hosts ${model} is paused.`,
      remedy: 'Resume that capacity in the Azure portal or the Fabric admin portal, then try again.',
    };
  }
  if (NO_CONNECTOR.test(text)) {
    return {
      kind: 'error',
      message: `This app is not connected to ${model}.`,
      remedy: 'Ask the app owner to add the connector to rayfin.yml and publish the app again.',
    };
  }
  if (
    category === 'network' ||
    status === 0 ||
    status === 404 ||
    status === 408 ||
    status === 429 ||
    (status !== null && status >= 500) ||
    UNREACHABLE.test(text)
  ) {
    return {
      kind: 'unavailable',
      message: `${Model} could not be reached.`,
      remedy: 'Try again in a minute. If it keeps failing, check that the model still exists and its capacity is running.',
    };
  }
  if (category === 'overflow') {
    return {
      kind: 'error',
      message: `${Model} returned more data than the app can read in one query.`,
      remedy: null,
    };
  }
  if (source === 'capacity-metrics' && category !== 'query' && GENERIC_ENGINE_FAILURE.test(text)) {
    // Every DirectQuery table of this model answers like this once its data source sign-in has lapsed.
    return {
      kind: 'unavailable',
      message: `${Model} could not read its data. The usual cause is an expired sign-in to its data source.`,
      remedy: CREDENTIAL_REMEDY,
    };
  }
  if (category === 'query') {
    return {
      kind: 'error',
      message: `${Model} could not run the query. Its tables or measures may differ from what the app expects.`,
      remedy: 'Check that this is the standard Fabric Capacity Metrics app or FUAM model.',
    };
  }
  return { kind: 'error', message: 'Reading the load failed.', remedy: null };
}

/** The typed error a connector result with `status: 'error'` becomes. */
export function errorFromQueryResult(error: ConnectorQueryError, source: BaselineSourceId): BaselineQueryError {
  return new BaselineQueryError(diagnose(error, source));
}

export function failure(
  code: BaselineFailure['code'],
  message: string,
  remedy: string | null = null
): BaselineFailure {
  return { ok: false, code, message, remedy };
}

/** Maps anything thrown while reading the load to the failure the caller returns. */
export function classifyError(error: unknown, source: BaselineSourceId): BaselineFailure {
  const { kind, message, remedy } = diagnose(error, source);
  return failure(kind, message, remedy);
}
