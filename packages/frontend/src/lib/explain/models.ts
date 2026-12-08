/** Step 1: the choice of data source and the counts of the list of semantic models. */
import { DEFAULT_SOURCE, UNSUPPORTED_NOTICE } from '@/lib/advisor/baseline/sources';
import type { BaselineSourceId } from '@/lib/advisor/baseline/types';
import { LIMITS } from '@/lib/planner/constants';
import { formatInt } from '@/lib/planner/format';

import type { Explanation } from './types';

/** Where the planner reads the models, the load of the capacity and what the queries cost from. */
export function explainDataSource(source: BaselineSourceId): Explanation {
  if (source === 'fuam') {
    return {
      kind: 'input',
      what: 'Where the load and the costs are read from',
      source:
        'Your choice. FUAM (Fabric Unified Admin Monitoring) is the default: the monitoring solution your organization runs, whose semantic model the planner reads with read-only DAX under your sign-in.',
      how: 'FUAM holds the capacity’s utilization every 30 seconds and, for each semantic model, a day’s Query and XMLA Read operations: how many ran, failed or were rejected, and their CU-seconds. The planner counts every Query operation on the model that ran, whoever sent it: reports, REST calls, people, a data agent’s DAX. The operations the capacity rejected never started and are left out; XMLA reads are another operation, offered as a choice.',
      note: 'FUAM is only as recent as its last refresh: step 2 says how old its newest reading is and links to the pipeline that refreshes it. It keeps a total per day, not each query, so the plan uses the average (not the P95 or the heaviest) and cannot measure test queries by itself: they are offered when the app is connected to the Capacity Events accelerator, whose events hold the cost of each query.',
    };
  }
  return {
    kind: 'input',
    what: 'Where the load and the costs are read from',
    source: 'Your choice. The semantic model of the Fabric Capacity Metrics app, read with read-only DAX under your sign-in.',
    how: 'It holds each hour of the last two weeks and lists the costly queries one by one, so the plan can also use the P95 or the heaviest query, and read back what test queries cost.',
    note: UNSUPPORTED_NOTICE,
  };
}

/** How many models the list holds, matches and shows; `allowed` is how many models the app's allow-list names, when it is a list. */
export function explainModelCount(
  input: { listed: number; matching: number; shown: number; allowed?: number | null },
  source: BaselineSourceId = DEFAULT_SOURCE
): Explanation {
  const { listed, matching, shown, allowed = null } = input;
  const base =
    source === 'fuam'
      ? 'FUAM: the semantic models it lists that have not been deleted.'
      : '{Source}: the semantic models it has seen on the capacities you can read.';
  return {
    kind: 'measured',
    what: 'Models in the list',
    source: allowed === null ? base : `${base} Only the ones this app may read are kept: its allow-list names ${formatInt(allowed)}.`,
    how:
      matching < listed
        ? `${formatInt(listed)} models listed; ${formatInt(matching)} match what you typed${shown < matching ? `; the list shows the first ${formatInt(shown)}` : ''}.`
        : `${formatInt(listed)} models listed${shown < matching ? `; the list shows the first ${formatInt(shown)}, so type to narrow it` : ''}.`,
  };
}

/** How many models a plan holds. */
export function explainModelLimit(): Explanation {
  return {
    kind: 'assumed',
    what: 'Models in a plan',
    source: `A limit of this planner, not of Fabric: a plan holds up to ${LIMITS.maxWorkloads} models so the forecast stays responsive.`,
    note: 'Plan one capacity at a time: the models of a plan share the capacity they run on.',
  };
}
