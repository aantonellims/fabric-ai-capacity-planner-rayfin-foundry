// What the run prints about a measurement: the table and the summary, from the result file itself, so that what is shown is what is written. Questions are named by their number
// (q1, q2, ...) and nothing else of a question or of its answer is ever in the file, so nothing else can be shown.
const fixed = (value) => Number(value).toFixed(3);
const one = (value) => Number(value).toFixed(1);

export function tableLines(measurement) {
  const head = ['Question', 'Agent CU-s', 'Billing rows', 'DAX queries', 'DAX CU-s', 'Total CU-s'];
  const rows = measurement.questions.map((q) => [q.id, fixed(q.agentCuSeconds), String(q.agentBillingRows), String(q.daxQueries), fixed(q.daxCuSeconds), fixed(q.totalCuSeconds)]);
  const widths = head.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
  const line = (cells) => cells.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  ').trimEnd();
  return [line(head), ...rows.map(line)];
}

export function summaryLines(measurement) {
  const s = measurement.summary;
  const lines = [
    `n = ${s.questions} ${s.questions === 1 ? 'question' : 'questions'}. Total CU-seconds per question (the agent plus its DAX): mean ${fixed(s.meanCuSeconds)}, median ${fixed(s.medianCuSeconds)}, P95 ${fixed(s.p95CuSeconds)}, maximum ${fixed(s.maxCuSeconds)}.`,
  ];
  if (s.questions < 20) lines.push('With fewer than 20 questions the P95 is close to the maximum: it says little about the rare, expensive question.');
  lines.push(`On average a question had ${one(s.meanBillingRows)} billing rows, ${one(s.meanToolCalls)} DAX tool calls of the agent and ${one(s.meanDaxQueries)} DAX queries recorded on the models (${fixed(s.meanDaxCuSeconds)} CU-seconds).`);
  return lines;
}
