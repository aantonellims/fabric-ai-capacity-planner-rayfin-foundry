import readline from 'node:readline/promises';
import tty from 'node:tty';

// Whether a person is at this terminal who can be asked a question. A script run by a pipeline, a test or another program never waits for an answer.
// (isatty looks at the two descriptors without opening a stream, so asking this changes nothing about how the script ends.)
export const canAsk = (env = process.env, isTty = tty.isatty) => Boolean(isTty(0) && isTty(1) && !env.CI);

// Asks the person to choose one of the choices by its number and returns its position. Returns undefined when the input ends or after `attempts` answers that are
// not a number from the list, so that a closed terminal can never leave the script waiting for ever, and the caller says what to pass instead.
export async function askChoice(question, choices, { input = process.stdin, output = process.stdout, attempts = 3 } = {}) {
  output.write(`${[question, ...choices.map((choice, index) => `  ${index + 1}) ${choice}`)].join('\n')}\n`);
  const lines = readline.createInterface({ input, output });
  const ended = new Promise((resolve) => lines.once('close', () => resolve(undefined)));
  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const answer = await Promise.race([lines.question(`Choose 1-${choices.length}: `), ended]);
      if (answer === undefined) return undefined;
      const number = Number(String(answer).trim());
      if (Number.isInteger(number) && number >= 1 && number <= choices.length) return number - 1;
      output.write(`"${String(answer).trim()}" is not a number from 1 to ${choices.length}.\n`);
    }
    return undefined;
  } finally {
    lines.close();
  }
}
