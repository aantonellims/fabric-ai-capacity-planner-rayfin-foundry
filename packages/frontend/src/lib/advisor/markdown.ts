/**
 * A small, safe Markdown parser for the advisor's answers. It produces a plain data tree that the
 * UI renders with React elements, so nothing the model writes can become markup: HTML in the text
 * stays text, and only http(s) links are ever links.
 *
 * Supported: paragraphs, headings, bold, italics, strikethrough, inline code, fenced code, bullet
 * and numbered lists (nested), block quotes, rules, GFM tables, links, and bare URLs. Anything else
 * is shown as the text it is.
 */

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'del'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] }
  | { t: 'br' };

export type Align = 'left' | 'center' | 'right' | null;

export interface ListItem {
  c: Block[];
}

export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; level: 1 | 2 | 3 | 4 | 5 | 6; c: Inline[] }
  | { t: 'code'; lang: string; v: string }
  | { t: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { t: 'quote'; c: Block[] }
  | { t: 'hr' }
  | { t: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] };

/** Longer answers are cut: the function already limits them, this is a second guard. */
export const MAX_MARKDOWN_CHARS = 30_000;
const MAX_DEPTH = 6;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLUMNS = 12;
const MAX_EMPHASIS_SPAN = 2_000;

/* ----------------------------------------------------------------------------------------- *
 * Links
 * ----------------------------------------------------------------------------------------- */

/** The normalized address of an http(s) link, or null for anything else. */
export function safeHref(raw: string): string | null {
  const url = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (url.length === 0 || url.length > 2_000 || /[\u0000-\u001f\u007f\s]/.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------------------------------- *
 * Inline
 * ----------------------------------------------------------------------------------------- */

interface InlineState {
  /** Work left for this paragraph; when it runs out the rest is plain text. */
  budget: number;
}

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;

function parseLinkAt(
  src: string,
  open: number
): { textSrc: string; url: string; end: number } | null {
  let depth = 0;
  let close = -1;
  for (let j = open; j < src.length; j += 1) {
    const ch = src[j];
    if (ch === '\\') {
      j += 1;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        close = j;
        break;
      }
    }
  }
  if (close < 0 || src[close + 1] !== '(') return null;

  let j = close + 2;
  while (src[j] === ' ') j += 1;
  let url = '';
  if (src[j] === '<') {
    const end = src.indexOf('>', j);
    if (end < 0) return null;
    url = src.slice(j + 1, end);
    j = end + 1;
  } else {
    let parens = 0;
    const start = j;
    for (; j < src.length; j += 1) {
      const ch = src[j];
      if (ch === ' ' || ch === '\n') break;
      if (ch === '(') parens += 1;
      if (ch === ')') {
        if (parens === 0) break;
        parens -= 1;
      }
    }
    url = src.slice(start, j);
  }
  while (src[j] === ' ') j += 1;
  if (src[j] === '"' || src[j] === "'") {
    const end = src.indexOf(src[j], j + 1);
    if (end < 0) return null;
    j = end + 1;
    while (src[j] === ' ') j += 1;
  }
  if (src[j] !== ')') return null;
  return { textSrc: src.slice(open + 1, close), url, end: j + 1 };
}

/** Index of the closing delimiter of an emphasis span that opens before `from`, or -1. */
function findClosing(src: string, from: number, ch: string, run: number, state: InlineState): number {
  const limit = Math.min(src.length, from + MAX_EMPHASIS_SPAN);
  let j = from;
  while (j < limit) {
    const c = src[j];
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '`') {
      let n = 0;
      while (src[j + n] === '`') n += 1;
      const end = src.indexOf('`'.repeat(n), j + n);
      j = end < 0 ? j + n : end + n;
      continue;
    }
    if (c === ch) {
      let n = 0;
      while (src[j + n] === ch) n += 1;
      const before = src[j - 1] ?? '';
      const after = src[j + n] ?? '';
      const closes =
        n === run &&
        j > from &&
        !/\s/.test(before) &&
        (ch !== '_' || !WORD.test(after));
      if (closes) {
        state.budget -= j - from;
        return j;
      }
      j += n;
      continue;
    }
    j += 1;
  }
  state.budget -= limit - from;
  return -1;
}

function trimBareUrl(url: string): string {
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1];
    if (/[.,;:!?'"*_~]/.test(last)) {
      end -= 1;
    } else if (last === ')' || last === ']') {
      const open = last === ')' ? '(' : '[';
      const slice = url.slice(0, end);
      if (slice.split(last).length > slice.split(open).length) end -= 1;
      else break;
    } else {
      break;
    }
  }
  return url.slice(0, end);
}

function parseInline(src: string, state: InlineState, allowLinks = true): Inline[] {
  const out: Inline[] = [];
  let text = '';
  const flush = () => {
    if (text.length > 0) out.push({ t: 'text', v: text });
    text = '';
  };

  let i = 0;
  while (i < src.length) {
    state.budget -= 1;
    if (state.budget <= 0) {
      text += src.slice(i);
      break;
    }
    const c = src[i];

    if (c === '\\') {
      const next = src[i + 1];
      if (next === '\n') {
        flush();
        out.push({ t: 'br' });
        i += 2;
      } else if (next !== undefined && PUNCTUATION.test(next)) {
        text += next;
        i += 2;
      } else {
        text += c;
        i += 1;
      }
      continue;
    }

    if (c === '\n') {
      text = text.replace(/ +$/, '');
      flush();
      out.push({ t: 'br' });
      i += 1;
      continue;
    }

    if (c === '`') {
      let n = 0;
      while (src[i + n] === '`') n += 1;
      const fence = '`'.repeat(n);
      let end = src.indexOf(fence, i + n);
      while (end >= 0 && src[end + n] === '`') {
        let more = n;
        while (src[end + more] === '`') more += 1;
        end = src.indexOf(fence, end + more);
      }
      if (end >= 0) {
        flush();
        let code = src.slice(i + n, end).replace(/\n/g, ' ');
        if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        out.push({ t: 'code', v: code });
        i = end + n;
      } else {
        text += fence;
        i += n;
      }
      continue;
    }

    if (allowLinks && (c === '[' || (c === '!' && src[i + 1] === '['))) {
      const image = c === '!';
      const link = parseLinkAt(src, image ? i + 1 : i);
      if (link) {
        const children = parseInline(link.textSrc, state, false);
        const href = safeHref(link.url);
        flush();
        // Images are never loaded: they become a link to the picture, or just their description.
        if (href) out.push({ t: 'link', href, c: children });
        else out.push(...children);
        i = link.end;
        continue;
      }
    }

    if (allowLinks && c === '<') {
      const auto = /^<(https?:\/\/[^\s<>]+)>/i.exec(src.slice(i, i + 2_100));
      const href = auto ? safeHref(auto[1]) : null;
      if (auto && href) {
        flush();
        out.push({ t: 'link', href, c: [{ t: 'text', v: auto[1] }] });
        i += auto[0].length;
        continue;
      }
    }

    if (allowLinks && (c === 'h' || c === 'H') && /^https?:\/\//i.test(src.slice(i, i + 8)) && !WORD.test(src[i - 1] ?? '')) {
      const match = /^https?:\/\/[^\s<>]+/i.exec(src.slice(i, i + 2_100));
      if (match) {
        const shown = trimBareUrl(match[0]);
        const href = safeHref(shown);
        if (href) {
          flush();
          out.push({ t: 'link', href, c: [{ t: 'text', v: shown }] });
          i += shown.length;
          continue;
        }
      }
    }

    if (c === '*' || c === '_' || c === '~') {
      let run = 0;
      while (src[i + run] === c) run += 1;
      const after = src[i + run] ?? '';
      const before = src[i - 1] ?? '';
      const opens =
        after !== '' &&
        !/\s/.test(after) &&
        (c === '~' ? run === 2 : run <= 3) &&
        (c !== '_' || !WORD.test(before));
      const close = opens ? findClosing(src, i + run, c, run, state) : -1;
      if (close >= 0) {
        flush();
        const inner = parseInline(src.slice(i + run, close), state, allowLinks);
        if (c === '~') out.push({ t: 'del', c: inner });
        else if (run === 1) out.push({ t: 'em', c: inner });
        else if (run === 2) out.push({ t: 'strong', c: inner });
        else out.push({ t: 'em', c: [{ t: 'strong', c: inner }] });
        i = close + run;
      } else {
        text += src.slice(i, i + run);
        i += run;
      }
      continue;
    }

    text += c;
    i += 1;
  }
  flush();
  return out;
}

function inlineOf(src: string): Inline[] {
  return parseInline(src, { budget: Math.max(2_000, src.length * 8) });
}

/* ----------------------------------------------------------------------------------------- *
 * Blocks
 * ----------------------------------------------------------------------------------------- */

const isBlank = (line: string) => line.trim().length === 0;
const indentOf = (line: string) => line.length - line.trimStart().length;

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ ]+(.*?))?[ ]*$/;
const RULE = /^ {0,3}([-*_])(?:[ ]*\1){2,}[ ]*$/;
const QUOTE = /^ {0,3}>/;
const LIST_MARKER = /^( *)([-*+]|\d{1,9}[.)])(?:( +)(?=\S)|[ ]*$)/;

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  for (let k = 0; k < row.length; k += 1) {
    if (row[k] === '\\' && row[k + 1] === '|') {
      cell += '|';
      k += 1;
    } else if (row[k] === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += row[k];
    }
  }
  cells.push(cell.trim());
  return cells;
}

function alignments(line: string, columns: number): Align[] | null {
  if (!line.includes('-')) return null;
  const cells = splitRow(line);
  if (cells.length !== columns || !cells.every((cell) => /^:?-+:?$/.test(cell))) return null;
  return cells.map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });
}

function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index];
  const next = lines[index + 1];
  if (header === undefined || next === undefined || !header.includes('|')) return false;
  return alignments(next, splitRow(header).length) !== null;
}

function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index];
  return (
    FENCE.test(line) ||
    (HEADING.test(line) && /^ {0,3}#{1,6}(?: |$)/.test(line)) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    LIST_MARKER.test(line) ||
    isTableStart(lines, index)
  );
}

function parseList(lines: string[], start: number, depth: number): { block: Block; next: number } {
  const first = LIST_MARKER.exec(lines[start]) as RegExpExecArray;
  const ordered = /\d/.test(first[2]);
  const items: ListItem[] = [];
  let i = start;

  while (i < lines.length) {
    const marker = LIST_MARKER.exec(lines[i]);
    if (!marker || /\d/.test(marker[2]) !== ordered) break;
    const indent = marker[1].length;
    if (indent >= first[1].length + 2 || indent + 1 < first[1].length) break;

    const contentStart = marker[0].length;
    const body = [lines[i].slice(contentStart)];
    i += 1;

    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) {
        let k = i;
        while (k < lines.length && isBlank(lines[k])) k += 1;
        if (k < lines.length && indentOf(lines[k]) >= first[1].length + 2) {
          for (; i < k; i += 1) body.push('');
          continue;
        }
        break;
      }
      const lineIndent = indentOf(line);
      if (lineIndent >= first[1].length + 2) {
        body.push(line.slice(Math.min(lineIndent, Math.max(contentStart, first[1].length + 2))));
        i += 1;
      } else if (!startsBlock(lines, i) && !isBlank(body[body.length - 1] ?? '')) {
        // A wrapped line of the item's text.
        body.push(line.trimStart());
        i += 1;
      } else {
        break;
      }
    }
    items.push({ c: parseBlocks(body, depth + 1) });

    // Blank lines between the items of one list do not end it.
    let next = i;
    while (next < lines.length && isBlank(lines[next])) next += 1;
    if (next > i && next < lines.length) {
      const following = LIST_MARKER.exec(lines[next]);
      if (
        following &&
        /\d/.test(following[2]) === ordered &&
        following[1].length < first[1].length + 2 &&
        following[1].length + 1 >= first[1].length
      ) {
        i = next;
      }
    }
  }

  return {
    block: { t: 'list', ordered, start: ordered ? Number.parseInt(first[2], 10) : 1, items },
    next: i,
  };
}

function parseTable(lines: string[], start: number): { block: Block; next: number } {
  const head = splitRow(lines[start]).slice(0, MAX_TABLE_COLUMNS);
  const columns = splitRow(lines[start]).length;
  const align = (alignments(lines[start + 1], columns) ?? []).slice(0, MAX_TABLE_COLUMNS);
  const rows: Inline[][][] = [];
  let i = start + 2;
  while (i < lines.length && rows.length < MAX_TABLE_ROWS) {
    const line = lines[i];
    if (isBlank(line) || !line.includes('|') || FENCE.test(line) || QUOTE.test(line)) break;
    const cells = splitRow(line);
    rows.push(head.map((_, column) => inlineOf(cells[column] ?? '')));
    i += 1;
  }
  return { block: { t: 'table', align, head: head.map(inlineOf), rows }, next: i };
}

function parseBlocks(lines: string[], depth: number): Block[] {
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    if (depth >= MAX_DEPTH) {
      blocks.push({ t: 'p', c: inlineOf(lines.slice(i).join('\n').trim()) });
      break;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i += 1;
      const closing = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ ]*$`);
      while (i < lines.length && !closing.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ t: 'code', lang: fence[2].slice(0, 20), v: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading && /^ {0,3}#{1,6}(?: |$)/.test(line)) {
      const content = (heading[2] ?? '').replace(/[ ]+#+$/, '');
      blocks.push({ t: 'h', level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6, c: inlineOf(content) });
      i += 1;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ t: 'hr' });
      i += 1;
      continue;
    }

    if (isTableStart(lines, i)) {
      const table = parseTable(lines, i);
      blocks.push(table.block);
      i = table.next;
      continue;
    }

    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) {
        inner.push(lines[i].replace(/^ {0,3}> ?/, ''));
        i += 1;
      }
      blocks.push({ t: 'quote', c: parseBlocks(inner, depth + 1) });
      continue;
    }

    if (LIST_MARKER.test(line)) {
      const list = parseList(lines, i, depth);
      blocks.push(list.block);
      i = list.next;
      continue;
    }

    const paragraph = [line.trim()];
    i += 1;
    while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i)) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ t: 'p', c: inlineOf(paragraph.join('\n')) });
  }
  return blocks;
}

export function parseMarkdown(source: string): Block[] {
  const clipped = source.length > MAX_MARKDOWN_CHARS ? `${source.slice(0, MAX_MARKDOWN_CHARS)}\n\n…` : source;
  return parseBlocks(clipped.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), 0);
}
