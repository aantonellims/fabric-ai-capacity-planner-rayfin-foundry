/**
 * Small helpers for reading what Fabric IQ answers. Its output is JSON text whose exact shape differs
 * per tool and per model, so everything here is defensive: nothing throws and nothing is assumed.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Case-insensitive property lookup: the tools do not agree on how they capitalize keys. */
export function pick(record: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(record, key)) return record[key];
  const lower = key.toLowerCase();
  for (const [name, value] of Object.entries(record)) {
    if (name.toLowerCase() === lower) return value;
  }
  return undefined;
}

export function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function isControlCode(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** Removes control characters (line breaks included), so a name cannot smuggle a second line into a prompt. */
export function stripControlCharacters(text: string): string {
  let out = '';
  for (const char of text) {
    out += isControlCode(char.codePointAt(0) ?? 0) ? ' ' : char;
  }
  return out;
}

/** A name or value from a model as one short line of plain text. Empty when it is not text. */
export function cleanText(value: unknown, max = 120): string {
  if (typeof value !== 'string') return '';
  const text = stripControlCharacters(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A name as the model spells it: control characters become spaces, nothing else changes except a hard length cap. */
export function cleanName(value: unknown, max = 120): string {
  if (typeof value !== 'string') return '';
  const text = stripControlCharacters(value).trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** A count from a value that should be a number but may arrive as a numeric string (Int64 values sometimes do). */
export function toCount(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

export type TextPart = { json: unknown } | { text: string };

/**
 * An ExecuteQuery answer with several queries is one JSON document per line, and a query that failed is a
 * line (or two) of plain text in its place. Pretty-printed JSON is not split: it is not an answer of that kind.
 */
export function splitParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let pending: string[] = [];
  const flush = () => {
    if (pending.length > 0) parts.push({ text: pending.join('\n') });
    pending = [];
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('{')) {
      const parsed = tryParseJson(line);
      if (parsed.ok) {
        flush();
        parts.push({ json: parsed.value });
        continue;
      }
    }
    pending.push(line);
  }
  flush();
  return parts;
}
