import { describe, expect, it } from 'vitest';

import { MAX_PATTERNS, MAX_QUESTION_CHARS } from './contracts';
import { parseQuestions, questionsMessage } from './questions';

describe('reading the questions the admin typed', () => {
  it('takes one question per line, in order, with the ids q1, q2 …', () => {
    const { questions, notes } = parseQuestions('How many orders last month?\nWhich products sell best?\n');
    expect(questions).toEqual([
      { id: 'q1', text: 'How many orders last month?' },
      { id: 'q2', text: 'Which products sell best?' },
    ]);
    expect(notes).toEqual([]);
  });

  it('drops blank lines, list markers and extra spaces', () => {
    const { questions } = parseQuestions('\n  1. How many   orders?  \n- Which products sell best?\n• Revenue by region\n2) Top five customers\n\n');
    expect(questions.map((q) => q.text)).toEqual(['How many orders?', 'Which products sell best?', 'Revenue by region', 'Top five customers']);
  });

  it('keeps a number that is part of the question', () => {
    expect(parseQuestions('2025 revenue by region').questions[0].text).toBe('2025 revenue by region');
  });

  it('counts a repeated question once, whatever its capitals, and says so', () => {
    const { questions, notes } = parseQuestions('Revenue by region\nrevenue BY region\nRevenue by region');
    expect(questions).toHaveLength(1);
    expect(notes).toEqual(['2 repeated questions were counted once.']);
  });

  it('leaves out a question that is too long, and says so', () => {
    const { questions, notes } = parseQuestions(`Short one\n${'x'.repeat(MAX_QUESTION_CHARS + 1)}`);
    expect(questions.map((q) => q.id)).toEqual(['q1']);
    expect(notes).toEqual([`1 question is longer than ${MAX_QUESTION_CHARS} characters and left out: shorten it.`]);
  });

  it('takes the most one measurement holds and says how many were left out', () => {
    const text = Array.from({ length: MAX_PATTERNS + 3 }, (_, i) => `Question number ${i + 1}`).join('\n');
    const { questions, notes } = parseQuestions(text);
    expect(questions).toHaveLength(MAX_PATTERNS);
    expect(questions.at(-1)?.id).toBe(`q${MAX_PATTERNS}`);
    expect(notes).toEqual([`3 questions are past the first ${MAX_PATTERNS} and left out: one measurement takes ${MAX_PATTERNS} at most.`]);
  });

  it('removes invisible and control characters', () => {
    expect(parseQuestions('Revenue\u200b by\u0007 region').questions[0].text).toBe('Revenue by region');
  });
});

describe('what the Calibrate tab asks the advisor', () => {
  const questions = [
    { id: 'q1', text: 'How many orders last month?' },
    { id: 'q2', text: 'Which products sell best?' },
  ];
  const message = questionsMessage({ id: '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab', name: 'Retail' }, questions);

  it('names the model by id and lists every question with its id', () => {
    expect(message).toContain('"Retail" (id 5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab)');
    expect(message).toContain('q1: How many orders last month?');
    expect(message).toContain('q2: Which products sell best?');
    expect(message).toContain('My 2 questions');
  });

  it('asks for one query per question, with origin "questions" and the unanswerable ones declared', () => {
    expect(message).toContain('origin "questions"');
    expect(message).toContain('under unanswered with the reason');
    expect(message).toContain('Do not add, merge or drop questions');
  });

  it('fits the advisor’s message limit even with the most questions of the most characters', () => {
    const most = Array.from({ length: MAX_PATTERNS }, (_, i) => ({ id: `q${i + 1}`, text: 'x'.repeat(MAX_QUESTION_CHARS) }));
    expect(questionsMessage({ id: '5d1f0c2e-aaaa-4bbb-8ccc-0123456789ab', name: 'A model with a rather long name'.repeat(3) }, most).length).toBeLessThan(8_000);
  });
});
