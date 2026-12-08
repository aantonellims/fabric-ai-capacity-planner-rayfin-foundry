// Talks to the deployed advisor agent with a mock app, printing the conversation as it happens.
// Usage: node scripts/turn.mjs --q "first message" [--q "second message" ...] [--baseline ok|stale|unavailable]
//        [--probes approve|decline] [--costs ok|pending] [--allow-list not-allowed|not-configured] [--statistics busy-day-curve]
//        [--inject] [--rounds 16] [--conv conv_id]
import { runConversation } from './agent-driver.mjs';
import { createMockApp } from './mock-app.mjs';

const args = process.argv.slice(2);
const values = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const arg = (name, fallback) => values(name)[0] ?? fallback;

const questions = values('q');
if (questions.length === 0) {
  console.error('Missing --q');
  process.exit(2);
}

const short = (value, n = 200) => {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  return s && s.length > n ? `${s.slice(0, n)}…(${s.length})` : s;
};

const app = createMockApp({
  baseline: arg('baseline', 'ok'),
  probes: arg('probes', 'approve'),
  costs: arg('costs', 'ok'),
  allowList: arg('allow-list'),
  statistics: arg('statistics'),
  inject: args.includes('--inject'),
});

const transcript = await runConversation({
  questions,
  app,
  maxRounds: Number(arg('rounds', '16')),
  conversation: arg('conv'),
  onEvent(event) {
    switch (event.type) {
      case 'conversation':
        console.log(`conversation ${event.id}`);
        break;
      case 'user':
        console.log(`\n>>> USER: ${event.text}`);
        break;
      case 'round':
        console.log(`-- round ${event.round}: ${event.status} ${(event.ms / 1000).toFixed(1)}s (in ${event.inputTokens}, out ${event.outputTokens})`);
        break;
      case 'assistant':
        console.log(`ASSISTANT: ${event.text}`);
        break;
      case 'harness':
        console.log(`  harness ${event.name}(${short(event.arguments, 100)})`);
        break;
      case 'fn':
        console.log(`  fn ${event.name}(${short(event.arguments, 160)}) => ${short(event.output, 200)}`);
        break;
      case 'approval':
        console.log(`  approval ${event.name} -> ${event.approve ? 'APPROVE' : 'DENY'}`);
        break;
      case 'error':
        console.log(`ERROR: ${event.text}`);
        break;
      default:
        break;
    }
  },
});

const t = transcript.totals;
console.log(`\ndone: ${t.rounds} rounds in ${(t.ms / 1000).toFixed(1)}s, tokens in ${t.inputTokens} out ${t.outputTokens}`);
if (transcript.turns.some((turn) => turn.error)) process.exitCode = 1;
