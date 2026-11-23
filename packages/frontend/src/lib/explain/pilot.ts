/** A pilot's measured questions, as they are when a saved scenario holds them. */
import { plural } from './text';
import type { Explanation } from './types';

/** How many questions the saved pilot holds. */
export function explainPilotQuestions(questions: number): Explanation {
  return {
    kind: 'input',
    what: 'Questions of the pilot',
    source: 'The scenario file you loaded: it holds questions measured with real users in a pilot, one row per question.',
    how: `${plural(questions, 'row', 'rows')}, each with the queries a question ran and the CU-seconds of its DAX (and of the data agent, when it has them). The forecast draws its questions from these rows.`,
    note: 'Fewer than 30 questions are only indicative. The Calibrate tab no longer imports a pilot: it measures the questions you type.',
  };
}
