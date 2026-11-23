import { describe, expect, it } from 'vitest';

import { resolveCapacity } from './capacity';
import type { MetricsCapacity } from './types';

const cap = (name: string, state = 'Active', id = `${name}-id-0000`): MetricsCapacity => ({
  id,
  name,
  sku: 'F8',
  region: 'West US 3',
  state,
});

describe('resolveCapacity', () => {
  const all = [cap('capacity001'), cap('capacity002', 'Suspended'), cap('Sales-Prod')];

  it('finds a capacity by name, ignoring case', () => {
    expect(resolveCapacity(all, 'CAPACITY002')).toEqual({ ok: true, capacity: all[1] });
    expect(resolveCapacity(all, ' sales-prod ')).toEqual({ ok: true, capacity: all[2] });
  });

  it('finds a capacity by id, and prefers an exact name to a partial one', () => {
    expect(resolveCapacity(all, 'capacity001-ID-0000')).toEqual({ ok: true, capacity: all[0] });
    const nested = [cap('prod'), cap('prod-eu')];
    expect(resolveCapacity(nested, 'prod')).toEqual({ ok: true, capacity: nested[0] });
  });

  it('accepts a name that is part of exactly one capacity name', () => {
    expect(resolveCapacity(all, 'sales')).toEqual({ ok: true, capacity: all[2] });
  });

  it('says which names match when several do, and which exist when none does', () => {
    expect(resolveCapacity(all, 'capacity')).toEqual({
      ok: false,
      code: 'error',
      message: 'More than one capacity matches "capacity": "capacity001", "capacity002".',
      remedy: 'Use the full name of one of them.',
    });
    expect(resolveCapacity(all, 'nope')).toEqual({
      ok: false,
      code: 'error',
      message: 'No capacity is named "nope". Known capacities: "capacity001", "capacity002", "Sales-Prod".',
      remedy: 'Use one of those names.',
    });
  });

  it('picks the only capacity, or the only active one, when no name is given', () => {
    expect(resolveCapacity([all[1]])).toEqual({ ok: true, capacity: all[1] });
    expect(resolveCapacity([all[0], all[1]])).toEqual({ ok: true, capacity: all[0] });
    expect(resolveCapacity(all, '  ')).toMatchObject({ ok: false, message: expect.stringContaining('Which capacity?') });
  });

  it('asks which one when it cannot tell, without listing more than a few', () => {
    const many = Array.from({ length: 12 }, (_, index) => cap(`cap${index}`));
    const result = resolveCapacity(many);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toBe(
      'Which capacity? Known capacities: "cap0", "cap1", "cap2", "cap3", "cap4", "cap5", "cap6", "cap7" and 4 more.'
    );
  });

  it('reports a model with no capacities', () => {
    expect(resolveCapacity([])).toMatchObject({ ok: false, code: 'no-data', message: 'The model lists no capacities.' });
    expect(resolveCapacity([], 'x')).toMatchObject({ ok: false, code: 'no-data' });
  });
});
