import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { askChoice, canAsk } from '../scripts/lib/prompt.mjs';

// A terminal that answers each question when it is asked: readline only hands a line to a question that is waiting for it, so the answers are written after the prompts.
// An answer of null closes the input, as Ctrl+D does.
function terminal(answers) {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = '';
  output.on('data', (chunk) => {
    shown += chunk;
    if (/Choose 1-\d+: $/.test(shown)) {
      shown += '\n';
      const next = answers.shift();
      if (next === null) input.end();
      else if (next !== undefined) input.write(`${next}\n`);
    }
  });
  return { input, output, shown: () => shown };
}

test('a choice is made by its number and its position is returned', async () => {
  const session = terminal(['2']);
  assert.equal(await askChoice('Which one?', ['one', 'two', 'three'], session), 1);
  assert.match(session.shown(), /Which one\?\n {2}1\) one\n {2}2\) two\n {2}3\) three\nChoose 1-3: /);
});

test('a wrong answer is asked again, and after three of them the question is given up', async () => {
  const retry = terminal(['x', '9', ' 3 ']);
  assert.equal(await askChoice('Which one?', ['a', 'b', 'c'], retry), 2);
  assert.match(retry.shown(), /"x" is not a number from 1 to 3\./);
  assert.match(retry.shown(), /"9" is not a number from 1 to 3\./);
  const giveUp = terminal(['0', '1.5', 'two', '1']);
  assert.equal(await askChoice('Which one?', ['a', 'b'], giveUp), undefined, 'the fourth answer is never read');
  assert.equal(await askChoice('Which one?', ['a', 'b'], { ...terminal(['x', 'y', '1']), attempts: 2 }), undefined, 'the number of attempts can be changed');
});

test('an input that ends gives up at once instead of leaving the script waiting', async () => {
  assert.equal(await askChoice('Which one?', ['a', 'b'], terminal([null])), undefined);
});

test('a question is only for a terminal on both sides, and never in a pipeline', () => {
  assert.equal(canAsk({}, () => true), true);
  assert.equal(canAsk({}, (descriptor) => descriptor === 0), false, 'output is not a terminal');
  assert.equal(canAsk({}, (descriptor) => descriptor === 1), false, 'input is not a terminal');
  assert.equal(canAsk({ CI: 'true' }, () => true), false);
  assert.equal(canAsk({ CI: '' }, () => true), true);
});
