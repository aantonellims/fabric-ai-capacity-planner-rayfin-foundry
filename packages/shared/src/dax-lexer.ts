/**
 * A small DAX lexer: comments, strings, 'Table' names and [Column] names are tokens, so a keyword inside a comment
 * or a string is never mistaken for code. The probe gate of the browser and the check that the `fabricIq` function
 * makes of a query (dax-metadata.ts) read DAX through it, so both read a query the same way.
 *
 * It follows the engine on every point that could hide code from the gate: line comments end at any line
 * terminator, block comments do not nest.
 *
 * Browser-safe: no Node.js imports.
 */

export type TokenKind = 'word' | 'quoted' | 'bracket' | 'string' | 'number' | 'punct';

export interface Token {
  kind: TokenKind;
  /** Source text: delimiters included for strings, 'Table' names and [Column] names. */
  text: string;
  /** Whitespace or a comment came before this token. */
  spaceBefore: boolean;
}

/** Control characters, and characters that are invisible or that some parsers read as a line break. */
function isForbiddenCharacter(c: number): boolean {
  if (c < 0x20) return c !== 0x09 && c !== 0x0a && c !== 0x0d;
  return (
    (c >= 0x7f && c <= 0x9f) ||
    c === 0x00ad ||
    c === 0x061c ||
    c === 0x180e ||
    (c >= 0x200b && c <= 0x200f) ||
    c === 0x2028 ||
    c === 0x2029 ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2060 && c <= 0x2064) ||
    (c >= 0x2066 && c <= 0x2069) ||
    c === 0xfeff ||
    (c >= 0xe0000 && c <= 0xe007f)
  );
}

/** Whether a text holds a control character, or one that is invisible or that some parsers read as a line break: such a query is not read at all. */
export function hasForbiddenCharacter(text: string): boolean {
  for (const ch of text) if (isForbiddenCharacter(ch.codePointAt(0) ?? 0)) return true;
  return false;
}

const DELIMITERS = new Set([...'()[]{},;"\'+-*/^&|<>=!%~:?@#$\\`']);
const NUMBER = /^(?:\d+\.?\d*|\.\d+)(?:[eE]\d+)?$/;
const SPACE = /\s/;

/** Index after the closing delimiter, where a doubled delimiter is an escaped one. -1 when not closed. */
function readDelimited(src: string, start: number, close: string): number {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === close) {
      if (src[i + 1] === close) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return -1;
}

export function lex(src: string): { tokens: Token[] } | { error: string } {
  const tokens: Token[] = [];
  let space = false;
  let i = 0;
  const push = (kind: TokenKind, text: string) => {
    tokens.push({ kind, text, spaceBefore: space && tokens.length > 0 });
    space = false;
  };

  while (i < src.length) {
    const c = src[i];
    if (SPACE.test(c)) {
      space = true;
      i++;
      continue;
    }
    const pair = src.slice(i, i + 2);
    if (pair === '//' || pair === '--') {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
      space = true;
      continue;
    }
    if (pair === '/*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) return { error: 'A comment is not closed.' };
      i = end + 2;
      space = true;
      continue;
    }
    if (c === '"' || c === "'" || c === '[') {
      const end = readDelimited(src, i, c === '[' ? ']' : c);
      if (end < 0) {
        return { error: c === '"' ? 'A string is not closed.' : c === "'" ? "A 'table name' is not closed." : 'A [name] is not closed.' };
      }
      push(c === '"' ? 'string' : c === "'" ? 'quoted' : 'bracket', src.slice(i, end));
      i = end;
      continue;
    }
    if (DELIMITERS.has(c)) {
      push('punct', c);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < src.length && !DELIMITERS.has(src[j]) && !SPACE.test(src[j])) j++;
    const text = src.slice(i, j);
    push(NUMBER.test(text) ? 'number' : 'word', text);
    i = j;
  }
  return { tokens };
}
