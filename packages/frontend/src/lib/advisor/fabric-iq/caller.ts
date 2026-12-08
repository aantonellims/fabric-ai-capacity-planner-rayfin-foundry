/**
 * The app's connection to the Fabric IQ MCP server: one tool call at a time, through the `fabricIq`
 * Rayfin function (it runs the call as the app identity and hands back the tool's text).
 *
 * Nothing here logs: the arguments hold DAX and model names, the results hold model content.
 */
import type { AppClient } from '@/lib/rayfin-client';
import type { AppFunctionsSchema } from '@rayfin-app/functions/types';

import { isRecord, pick, splitParts, stripControlCharacters, tryParseJson } from './json';

export type FabricIqOutcome =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; code: string; message: string };

export type FabricIqFailure = Extract<FabricIqOutcome, { ok: false }>;

/** Calls one Fabric IQ tool. Rejects only when `signal` aborts; every other problem is a failed outcome. */
export type FabricIqCall = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<FabricIqOutcome>;

/** The server side of a call stops at 120 seconds and the function host at about 250. */
export const FABRIC_IQ_TIMEOUT_MS = 130_000;

const DEFAULT_ERROR = 'Fabric IQ reported an error.';
const GUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EMAIL = /[^\s@<>()[\]"']+@[^\s@<>()[\]"']+\.[^\s@<>()[\]"']+/g;
const DUPLICATED_DAX_PREFIX = /^(DAX query [a-z ]*error:)\s*DAX query execution failed:\s*/i;

/* ----------------------------------------------------------------------------------------- *
 * Messages that are safe to show: one line, no identifiers
 * ----------------------------------------------------------------------------------------- */

/**
 * The first line of an error text as a short sentence for the admin or the agent: request and activity
 * ids, GUIDs and e-mail addresses are removed, and so is everything after the first line.
 */
export function safeMessage(text: unknown, max = 200): string {
  if (typeof text !== 'string') return '';
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return '';
  const cleaned = stripControlCharacters(line)
    .replace(/\s*RootActivityId:\s*\S+/gi, '')
    .replace(DUPLICATED_DAX_PREFIX, '$1 ')
    .replace(GUID, '<id>')
    .replace(EMAIL, '<user>')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/* ----------------------------------------------------------------------------------------- *
 * Cancellation
 * ----------------------------------------------------------------------------------------- */

export function abortError(): Error {
  return new DOMException('The request was cancelled.', 'AbortError');
}

export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

/** The function call takes no AbortSignal: stop waiting for it, the request itself runs to its end. */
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

/* ----------------------------------------------------------------------------------------- *
 * The caller
 * ----------------------------------------------------------------------------------------- */

const fail = (code: string, message: string): FabricIqFailure => ({ ok: false, code, message });

/** A friendly failure for anything the client or the function host threw. Never echoes the error. */
function transportFailure(error: unknown): FabricIqFailure {
  const name = error instanceof Error ? error.name : '';
  const text = error instanceof Error ? error.message : '';
  if (name === 'MissingRayfinConfigError') return fail('unavailable', 'Fabric IQ is not available in this environment.');
  if (/timeout|timed out/i.test(`${name} ${text}`)) return fail('unavailable', 'Fabric IQ took too long to answer.');
  if (name === 'NetworkError' || (error instanceof TypeError && /fetch|network/i.test(text))) {
    return fail('unavailable', 'Fabric IQ could not be reached. Check the connection and try again.');
  }
  return fail('unavailable', 'Fabric IQ could not be reached.');
}

type FunctionResult = AppFunctionsSchema['fabricIq']['output'];

function toOutcome(result: unknown): FabricIqOutcome {
  if (!isRecord(result)) return fail('tool_error', 'Fabric IQ sent an answer the app could not read.');
  const candidate = result as Partial<FunctionResult>;
  if (candidate.ok === true) {
    return { ok: true, text: typeof candidate.text === 'string' ? candidate.text : '', truncated: candidate.truncated === true };
  }
  if (candidate.ok === false) {
    const code = typeof candidate.code === 'string' && candidate.code.trim() !== '' ? candidate.code.trim() : 'tool_error';
    return failureOf(code, typeof candidate.message === 'string' ? candidate.message : '');
  }
  return fail('tool_error', 'Fabric IQ sent an answer the app could not read.');
}

export interface FabricIqCallerOptions {
  /**
   * ExecuteQuery answers with `{"rows": n, "columns": [...]}` per query instead of the data. For probe runs, which only
   * need to know that a query ran. Other tools ignore it. The function does this for every query that is not one of the
   * app's own metadata reads whatever the browser asks for (a probe is such a query), so this option can only narrow an
   * answer: it also summarizes the metadata reads, which `inspectModel` needs with their rows, so that one needs a
   * caller without this option.
   */
  summaryOnly?: boolean;
  /**
   * How a call reaches the bridge: the `fabricIq` function through the Rayfin client unless said otherwise. A host with
   * no browser session (a script that drives the app's own code) brings its own.
   */
  invoke?: (request: { tool: string; argsJson: string; summaryOnly?: true }, options: { timeoutMs: number }) => Promise<unknown>;
  /** The waits, in milliseconds, before each new try of a call the bridge refused for being busy. */
  busyWaitsMs?: readonly number[];
}

/**
 * A call the bridge refuses for being busy (HTTP 429) was not run, so asking again costs nothing. A short burst is over in
 * seconds, but the bridge also blocks a user for two minutes or more once a burst of calls was too much ("RequestBlocked", with a
 * Retry-After of 130 seconds, seen when two probe runs went at once), so the waits add up to almost three minutes before the call counts as refused.
 */
export const BUSY_WAITS_MS: readonly number[] = [3_000, 6_000, 12_000, 30_000, 60_000, 60_000];

/** Waits, and gives up at once with an AbortError when the signal aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Calls the Fabric IQ bridge function. A transport problem or a refused call becomes `{ ok: false }`; a call refused
 * for being busy is tried again after a short wait (`BUSY_WAITS_MS`) before it counts as refused.
 * A signal that is aborted, before or during the call, rejects with an AbortError.
 */
export function createFabricIqCaller(options: FabricIqCallerOptions = {}): FabricIqCall {
  const summaryOnly = options.summaryOnly === true;
  const waits = options.busyWaitsMs ?? BUSY_WAITS_MS;
  let loading: Promise<AppClient> | null = null;
  // Loaded on the first call, so rendering the app never touches the Rayfin client. Calls that start together
  // share the one load, and a load that failed is tried again by the next call.
  const client = () =>
    (loading ??= import('@/lib/rayfin-client')
      .then((module) => module.getRayfinClient())
      .catch((error: unknown) => {
        loading = null;
        throw error;
      }));
  const invoke = options.invoke ?? (async (request, timing) => (await client()).functions.fabricIq.invoke({ request }, timing));

  const once = async (tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<FabricIqOutcome> => {
    const argsJson = JSON.stringify(args);
    const request = summaryOnly && tool === 'ExecuteQuery' ? { tool, argsJson, summaryOnly: true as const } : { tool, argsJson };
    let result: unknown;
    try {
      result = await raceAbort(invoke(request, { timeoutMs: FABRIC_IQ_TIMEOUT_MS }), signal);
    } catch (error) {
      if (isAbortError(error)) throw error;
      return transportFailure(error);
    }
    return toOutcome(result);
  };

  return async (tool, args, signal) => {
    if (signal?.aborted) throw abortError();
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await once(tool, args, signal);
      if (outcome.ok || outcome.code !== 'rate_limited' || attempt >= waits.length) return outcome;
      await pause(waits[attempt], signal);
    }
  };
}

/* ----------------------------------------------------------------------------------------- *
 * Errors that arrive as normal text
 *
 * The function reports `ok: true` for a tool that answered, even when the answer is an error:
 *  - DAX that does not run: plain text starting "DAX query syntax error: ..." (the bridge keeps the engine's text for the
 *    app's own metadata queries; for a query that reads data it is the fixed line "DAX query failed. ...")
 *  - an argument the server refuses: JSON { "Status": "error", "Error": { "Code", "Message", ... } }
 * For a query that reads data (every probe, and any query when `summaryOnly` is set) the bridge replaces each result by
 * `{"rows": n, "columns": [...]}` (a success) and a failure, or an answer it cannot summarize, by that fixed line, so no
 * text of the engine arrives for it. The message of a call the bridge refused is cut at 300 characters, so a JSON error
 * can also arrive cut in the middle.
 * ----------------------------------------------------------------------------------------- */

interface InBandError {
  code: string;
  message: string;
}

const PERMISSION_CODE = /unauthori[sz]ed|forbidden|permission|access.?denied|not.?authori[sz]ed/i;
const NOT_FOUND_CODE = /not.?found/i;
/** What the bridge says when the model is not on its allow-list (a `bad_request`). */
const NOT_ALLOWED_TEXT = /not on the list of models/i;
const PERMISSION_TEXT =
  /\b(?:unauthori[sz]ed|forbidden|access denied|not authori[sz]ed|permission|(?:do|does) not have (?:access|permission)|no access)\b/i;
const ERROR_TEXT = /^(?:error|failed|failure|exception)\b|\b(?:not found|does not exist)\b/i;

const CUT_STATUS_ERROR = /"status"\s*:\s*"(?:error|failed|failure)"/i;
const CUT_ERROR_OBJECT = /"error"\s*:\s*\{/i;
const CUT_MESSAGE = /"(?:answer|message)"\s*:\s*"((?:[^"\\]|\\.)*)/i;
const CUT_REFUSED = /"httpstatuscode"\s*:\s*40[13]\b|"code"\s*:\s*"[^"]*(?:unauthori[sz]ed|forbidden|permission)/i;
const CUT_NOT_FOUND = /"httpstatuscode"\s*:\s*404\b|"code"\s*:\s*"[^"]*not.?found/i;
/** A cut answer is short; a long text that merely looks like JSON is for the parsers to judge. */
const MAX_CUT_ERROR_CHARS = 1_000;

function hasContent(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return isRecord(value) && Object.keys(value).length > 0;
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}

function errorFromDocument(doc: unknown): InBandError | null {
  if (!isRecord(doc)) return null;
  const status = pick(doc, 'status');
  const execution = pick(doc, 'executionResult');
  const executionError = isRecord(execution) ? (pick(execution, 'error') ?? pick(execution, 'errors')) : undefined;
  const found = [pick(doc, 'error'), executionError].find(hasContent);
  const failedStatus = typeof status === 'string' && /^(?:error|failed|failure)$/i.test(status.trim());
  if (!failedStatus && found === undefined) return null;

  const details = Array.isArray(found) ? found[0] : found;
  const record = isRecord(details) ? details : null;
  const message =
    safeMessage(
      firstText(
        record && pick(record, 'message'),
        typeof details === 'string' ? details : undefined,
        pick(doc, 'answer'),
        pick(doc, 'message')
      )
    ) || DEFAULT_ERROR;

  const httpStatus = record ? Number(pick(record, 'httpStatusCode')) : NaN;
  const errorCode = record ? pick(record, 'code') : undefined;
  const refused = httpStatus === 401 || httpStatus === 403 || (typeof errorCode === 'string' && PERMISSION_CODE.test(errorCode));
  const missing = httpStatus === 404 || (typeof errorCode === 'string' && NOT_FOUND_CODE.test(errorCode));
  return { code: refused ? 'no-permission' : missing ? 'not-found' : 'tool_error', message };
}

/** Reads a JSON string body that may have been cut in the middle of an escape sequence. */
function unescapeJson(text: string): string {
  const closed = tryParseJson(`"${text}"`);
  if (closed.ok && typeof closed.value === 'string') return closed.value;
  return text.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\(.)/g, '$1');
}

/** A JSON error answer that was cut before it ended, so it does not parse but still says it is an error. */
function cutJsonError(text: string): InBandError | null {
  if (text.length > MAX_CUT_ERROR_CHARS) return null;
  if (!CUT_STATUS_ERROR.test(text) && !CUT_ERROR_OBJECT.test(text)) return null;
  const message = CUT_MESSAGE.exec(text);
  return {
    code: CUT_REFUSED.test(text) ? 'no-permission' : CUT_NOT_FOUND.test(text) ? 'not-found' : 'tool_error',
    message: safeMessage(message ? unescapeJson(message[1]) : '') || DEFAULT_ERROR,
  };
}

function plainTextError(text: string): InBandError | null {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  if (/^DAX query\b/i.test(line) && /\b(?:error|failed)\b/i.test(line)) return { code: 'tool_error', message: safeMessage(line) };
  if (line.startsWith('{')) return cutJsonError(text);
  // JSON-like text is the parsers' business, and so is the "--- Query n ---" text of a JMESPath answer.
  if (line.startsWith('[') || line.startsWith('---') || text.length > 600) return null;
  if (PERMISSION_TEXT.test(line)) return { code: 'no-permission', message: safeMessage(line) };
  if (ERROR_TEXT.test(line)) return { code: 'tool_error', message: safeMessage(line) };
  return null;
}

function findInBandError(text: string): InBandError | null {
  if (text.startsWith('{') || text.startsWith('[')) {
    const whole = tryParseJson(text);
    if (whole.ok) return errorFromDocument(whole.value);
  }
  const parts = splitParts(text);
  if (parts.length === 0) return null;
  const verdicts = parts.map((part) => ('json' in part ? errorFromDocument(part.json) : plainTextError(part.text)));
  // With several queries in one call some can fail and the others still answer: that is not a failed call.
  return verdicts.every((verdict) => verdict !== null) ? verdicts[0] : null;
}

/**
 * Turns an answer that is really an error into `{ ok: false, code: 'tool_error' }` (or 'no-permission' when the
 * server says the caller may not read the item, 'not-found' when it says the item does not exist or is not visible)
 * with a short message that holds no identifiers and no payload. An answer with several parts is a failure only
 * when every part failed. A call that already failed gets the same care: an error document in its message becomes
 * a clean message (with the code it implies, when the code was the generic 'tool_error'), and the bridge's refusal
 * of a model that is not on its allow-list, a 'bad_request', becomes 'not-allowed'. Idempotent.
 */
export function normalizeOutcome(outcome: FabricIqOutcome): FabricIqOutcome {
  if (!outcome.ok) return failureOf(String(outcome.code ?? '').trim() || 'tool_error', typeof outcome.message === 'string' ? outcome.message : '');
  const text = (typeof outcome.text === 'string' ? outcome.text : '').replace(/^\uFEFF/, '').trim();
  if (text === '') return fail('tool_error', 'Fabric IQ returned an empty answer.');
  const found = findInBandError(text);
  return found ? fail(found.code, found.message) : outcome;
}

/** An error document that arrived as the message of a failed call, whole or cut. */
function errorOfJsonText(text: string): InBandError | null {
  const whole = tryParseJson(text);
  return whole.ok ? errorFromDocument(whole.value) : cutJsonError(text);
}

function failureOf(code: string, message: string): FabricIqFailure {
  const trimmed = message.trim();
  const found = trimmed.startsWith('{') ? errorOfJsonText(trimmed) : null;
  const text = found?.message ?? (safeMessage(message) || DEFAULT_ERROR);
  if (code === 'bad_request' && NOT_ALLOWED_TEXT.test(trimmed)) return fail('not-allowed', text);
  return fail(code === 'tool_error' && found ? found.code : code, text);
}

/** Calls a tool and normalizes the answer. Never rejects: an aborted call is a failure with code 'aborted'. */
export async function runTool(
  call: FabricIqCall,
  tool: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<FabricIqOutcome> {
  try {
    return normalizeOutcome(await call(tool, args, signal));
  } catch (error) {
    if (isAbortError(error)) return fail('aborted', 'The request was cancelled.');
    return fail('unavailable', 'Fabric IQ could not be reached.');
  }
}
