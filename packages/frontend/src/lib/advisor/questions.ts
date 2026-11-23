/**
 * The admin's own questions, typed on the Calibrate tab: read from the text box, and put to the advisor, which writes
 * the DAX each one would run and plans them (`plan_probes` with origin "questions").
 */
import { MAX_PATTERNS, MAX_QUESTION_CHARS, type MeasuredQuestion } from './contracts';

/** What the admin has done on the Calibrate tab: kept by the page, because the tab is left whenever they look at the plan. */
export interface CalibrateDraft {
  /** The questions as typed, one per line. */
  text: string;
  /** The model picked when the plan has several. */
  modelId: string | null;
  /** The run that was in place when the admin asked, so a run that came before is not taken for the answer. */
  request: { previousPlanId: string | null } | null;
}

export const EMPTY_DRAFT: CalibrateDraft = { text: '', modelId: null, request: null };

export interface ParsedQuestions {
  questions: MeasuredQuestion[];
  /** What was left out of the text, in words the admin can act on. */
  notes: string[];
}

/** Characters nobody types on purpose: control and invisible ones. Line breaks and tabs are kept. */
function isHidden(code: number): boolean {
  if (code < 0x20) return code !== 0x09 && code !== 0x0a && code !== 0x0d;
  return (
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x061c ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}
const withoutHidden = (text: string) => Array.from(text, (ch) => (isHidden(ch.codePointAt(0) ?? 0) ? ' ' : ch)).join('');
/** A list marker the admin may have pasted along: "-", "*", "•", "1." or "2)". */
const LIST_MARKER = /^\s*(?:[-*•]|\d{1,3}[.)])\s+/;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * One question per line. Blank lines, list markers and repeats (whatever the capitals) are dropped, a question longer
 * than the limit is left out and said so, and so are the ones past the most a measurement takes. Ids are q1, q2 ... in
 * the order of the text.
 */
export function parseQuestions(text: string): ParsedQuestions {
  const seen = new Set<string>();
  const questions: MeasuredQuestion[] = [];
  let tooLong = 0;
  let repeated = 0;
  let beyond = 0;

  for (const raw of withoutHidden(text).split(/\r?\n/)) {
    const line = raw.replace(LIST_MARKER, '').replace(/\s+/g, ' ').trim();
    if (line === '') continue;
    if (line.length > MAX_QUESTION_CHARS) {
      tooLong += 1;
      continue;
    }
    const key = line.toLowerCase();
    if (seen.has(key)) {
      repeated += 1;
      continue;
    }
    seen.add(key);
    if (questions.length >= MAX_PATTERNS) {
      beyond += 1;
      continue;
    }
    questions.push({ id: `q${questions.length + 1}`, text: line });
  }

  const notes: string[] = [];
  if (tooLong > 0) notes.push(`${count(tooLong, 'question is', 'questions are')} longer than ${MAX_QUESTION_CHARS} characters and left out: shorten ${tooLong === 1 ? 'it' : 'them'}.`);
  if (beyond > 0) notes.push(`${count(beyond, 'question is', 'questions are')} past the first ${MAX_PATTERNS} and left out: one measurement takes ${MAX_PATTERNS} at most.`);
  if (repeated > 0) notes.push(`${count(repeated, 'repeated question was', 'repeated questions were')} counted once.`);
  return { questions, notes };
}

/**
 * What the Calibrate tab asks the advisor on the admin's behalf. It names the model by id, so the advisor needs no
 * search, and lists the questions with the ids the plan refers to them by. The app keeps the same list and checks the
 * plan against it, so what the advisor does with the questions can be neither more nor less than what is written here.
 */
export function questionsMessage(model: { id: string; name: string }, questions: MeasuredQuestion[]): string {
  const list = questions.map((q) => `${q.id}: ${q.text}`).join('\n');
  return [
    `Measure what the semantic model "${model.name}" (id ${model.id}) costs per DAX query for my own questions (Calibrate tab). Inspect the model first.`,
    `My ${count(questions.length, 'question', 'questions')}, each with the id the plan uses for it:\n${list}`,
    'For each question write the read-only DAX query a Fabric data agent would send to answer it, from the model’s own tables, columns and measures (use find_filter_values for any value I name). Then call plan_probes with origin "questions": one pattern per question with its id, my question word for word as the description, and the questions the model cannot answer under unanswered with the reason. Do not add, merge or drop questions. Show me the plan first. This is a new request: plan it even if an earlier plan in this conversation covered the same questions.',
  ].join('\n\n');
}
