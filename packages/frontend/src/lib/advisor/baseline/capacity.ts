import { failure } from './errors';
import type { BaselineFailure, MetricsCapacity } from './types';

export type CapacityChoice = { ok: true; capacity: MetricsCapacity } | BaselineFailure;

const LISTED = 8;

function names(capacities: MetricsCapacity[]): string {
  const shown = capacities.slice(0, LISTED).map((capacity) => `"${capacity.name}"`);
  const more = capacities.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

/**
 * Picks the capacity a name or id refers to: an exact match first, then a name that contains the text. With
 * no name it picks the only capacity, or the only active one. Otherwise it says which names it knows, so a
 * caller that cannot ask the admin (the advisor agent) can try again with a real name.
 */
export function resolveCapacity(capacities: MetricsCapacity[], name?: string): CapacityChoice {
  const wanted = name?.trim().toLowerCase();
  if (wanted) {
    const exact = capacities.filter((c) => c.name.toLowerCase() === wanted || c.id.toLowerCase() === wanted);
    const matches = exact.length > 0 ? exact : capacities.filter((c) => c.name.toLowerCase().includes(wanted));
    if (matches.length === 1) return { ok: true, capacity: matches[0] };
    if (matches.length > 1) {
      return failure('error', `More than one capacity matches "${name}": ${names(matches)}.`, 'Use the full name of one of them.');
    }
    return failure(
      capacities.length === 0 ? 'no-data' : 'error',
      capacities.length === 0
        ? 'The model lists no capacities.'
        : `No capacity is named "${name}". Known capacities: ${names(capacities)}.`,
      capacities.length === 0 ? null : 'Use one of those names.'
    );
  }

  if (capacities.length === 0) return failure('no-data', 'The model lists no capacities.');
  if (capacities.length === 1) return { ok: true, capacity: capacities[0] };
  const active = capacities.filter((c) => c.state === 'Active');
  if (active.length === 1) return { ok: true, capacity: active[0] };
  return failure('error', `Which capacity? Known capacities: ${names(capacities)}.`, 'Say which one to read.');
}
