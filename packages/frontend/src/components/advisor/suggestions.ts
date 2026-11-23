import { DEFAULT_PROBE_SETTINGS, settingsSentence, type ProbeSettings } from '@/lib/advisor/probe-settings';

/** What the empty panel offers to ask, one click each. */
export const SUGGESTIONS = [
  {
    label: "Read my capacity's current load",
    message: "Read my capacity's current load.",
  },
  {
    label: 'Profile a semantic model and see what it holds',
    message:
      'Profile the semantic model in my plan and tell me what you could read about it. If the plan has no model yet, ask me which model to look at.',
  },
  {
    label: 'Estimate the capacity for 200 daily users asking 8 questions a day',
    message: 'Estimate the capacity for 200 daily users asking 8 questions a day.',
  },
] as const;

/** What the flow asks the advisor on the admin's behalf: it names the model by id, so the advisor needs no search, and says how many test queries and how heavy. */
export function probeMessage(model: { id: string; name: string }, settings: ProbeSettings = DEFAULT_PROBE_SETTINGS): string {
  return `Measure what the semantic model "${model.name}" (id ${model.id}) costs per DAX query, using test queries. Inspect the model first. ${settingsSentence(settings)} Write business questions that spread over its main fact tables, its dimensions and its measures, with a variety of questions and calculations (not only rankings). Show me the plan first.`;
}
