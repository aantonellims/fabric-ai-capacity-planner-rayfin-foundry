import type { QueryTier } from '@/lib/advisor/contracts';
import type { TraceEntry } from '@/lib/advisor/loop';

export const TIER_LABEL: Record<QueryTier, string> = {
  aggregate: 'Aggregate',
  slice: 'Slice',
  'time-intelligence': 'Time intelligence',
  ratio: 'Ratio',
  'distinct-or-many-to-many': 'Distinct or many-to-many',
  'multi-dimension': 'Many dimensions',
  directquery: 'DirectQuery',
};

/** What an admin reads for a tool the advisor used, instead of its technical name. */
const APP_LABEL: Record<string, string> = {
  get_scenario: 'Read the plan',
  get_capacity_baseline: 'Read capacity load',
  find_semantic_models: 'Searched for semantic models',
  inspect_semantic_model: 'Profiled the model',
  find_filter_values: 'Looked up values',
  propose_scenario_patch: 'Proposed a change',
  run_forecast: 'Ran the forecast',
  plan_probes: 'Planned probes',
  read_probe_costs: 'Read probe costs',
};

const SKILL_KEYS = ['name', 'skill', 'skill_name', 'skillName'];

/** The skill a harness `skill` call loaded. Its arguments may have been cut, so read them leniently. */
export function skillNameOf(argsJson: string | undefined): string | null {
  if (!argsJson) return null;
  try {
    const parsed: unknown = JSON.parse(argsJson);
    if (typeof parsed === 'string' && parsed.trim()) return parsed.trim().slice(0, 60);
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      for (const key of SKILL_KEYS) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 60);
      }
    }
    return null;
  } catch {
    const match = /"(?:name|skill|skill_name|skillName)"\s*:\s*"([^"]{1,60})"/.exec(argsJson);
    return match ? match[1] : null;
  }
}

export function traceLabel(entry: Pick<TraceEntry, 'origin' | 'name' | 'argsJson' | 'resultPreview'>): string {
  if (entry.origin === 'app') {
    // A proposal the plan already held is not a failure and not a change: the row says so. The decision opens the
    // result, so a cut preview still shows it.
    if (entry.name === 'propose_scenario_patch' && /^\s*\{\s*"decision"\s*:\s*"unchanged"/.test(entry.resultPreview ?? '')) {
      return `${APP_LABEL.propose_scenario_patch}: no change needed`;
    }
    return APP_LABEL[entry.name] ?? 'Used an app tool';
  }
  if (entry.origin === 'harness') {
    if (entry.name !== 'skill') return 'Took a built-in step';
    const skill = skillNameOf(entry.argsJson);
    return skill ? `Loaded the ${skill} guidance` : 'Loaded skill guidance';
  }
  return 'Used a tool';
}

/** Readable arguments for the details of a trace row, cut so a long query cannot flood the panel. */
export function prettyArguments(argsJson: string | undefined, max = 1_500): string {
  if (!argsJson) return '';
  let text = argsJson;
  try {
    text = JSON.stringify(JSON.parse(argsJson), null, 2);
  } catch {
    // Keep what came: it may have been cut.
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
