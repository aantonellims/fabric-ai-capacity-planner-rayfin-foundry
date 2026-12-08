import { describe, expect, it, vi } from 'vitest';

import { EVERY_MODEL, allowanceOf, isAllowed, readAllowance, restrictToAllowed } from './allowance';

const A = 'a0000000-0000-0000-0000-00000000000a';
const B = 'b0000000-0000-0000-0000-00000000000b';
const C = 'c0000000-0000-0000-0000-00000000000c';

const models = [A, B, C].map((id) => ({ id, name: id.slice(0, 1), workspaceId: 'ws', workspaceName: 'W', capacityId: 'cap' }));
const capacities = [{ id: 'cap', name: 'capacity001', state: 'Active', region: 'West US 3', sku: 'F8', skuSource: 'fabric' as const }];

describe('allowanceOf', () => {
  it('reads what the allowedModels function says: every model, a list in lower case, or none', () => {
    expect(allowanceOf({ mode: 'all', ids: [] })).toEqual({ mode: 'all' });
    expect(allowanceOf({ mode: 'not-configured', ids: [] })).toEqual({ mode: 'not-configured' });
    expect(allowanceOf({ mode: 'list', ids: [A.toUpperCase(), B] })).toEqual({ mode: 'list', ids: new Set([A, B]) });
  });

  it('never lets an id widen what the function did not say, and ignores what is not an id', () => {
    expect(allowanceOf({ mode: 'all', ids: [A] })).toEqual({ mode: 'all' });
    expect(allowanceOf({ mode: 'not-configured', ids: [A] })).toEqual({ mode: 'not-configured' });
    expect(allowanceOf({ mode: 'list', ids: [A, 7, null, '', '  ', {}] })).toEqual({ mode: 'list', ids: new Set([A]) });
  });

  it('is null for an answer it cannot read, so the caller can say so instead of guessing a mode', () => {
    for (const answer of [undefined, null, 'all', 7, [], {}, { mode: 'everything' }, { mode: 'list' }, { mode: 'list', ids: A }, { ids: [A] }]) {
      expect(allowanceOf(answer), JSON.stringify(answer)).toBeNull();
    }
  });
});

describe('isAllowed and restrictToAllowed', () => {
  it('allows a listed model whatever its letter case, every model for the star, and none when not configured', () => {
    const list = { mode: 'list' as const, ids: new Set([A]) };
    expect(isAllowed(list, A.toUpperCase())).toBe(true);
    expect(isAllowed(list, B)).toBe(false);
    expect(isAllowed(EVERY_MODEL, B)).toBe(true);
    expect(isAllowed({ mode: 'not-configured' }, A)).toBe(false);
  });

  it('keeps every model for the star, only the listed ones for a list, and none when not configured, with the capacities as they are', () => {
    const catalog = { models, capacities, allowance: EVERY_MODEL };
    expect(restrictToAllowed(catalog)).toBe(catalog);
    expect(restrictToAllowed({ ...catalog, allowance: { mode: 'list', ids: new Set([C, A]) } }).models.map((m) => m.id)).toEqual([A, C]);
    expect(restrictToAllowed({ ...catalog, allowance: { mode: 'list', ids: new Set(['d0000000-0000-0000-0000-00000000000d']) } }).models).toEqual([]);
    const none = restrictToAllowed({ ...catalog, allowance: { mode: 'not-configured' } });
    expect(none.models).toEqual([]);
    expect(none.capacities).toBe(capacities);
  });
});

describe('readAllowance', () => {
  it('asks the function once, with a time limit, and gives back what it allows', async () => {
    const invoke = vi.fn(async () => ({ mode: 'list', ids: [A] }));
    expect(await readAllowance(invoke)).toEqual({ ok: true, allowance: { mode: 'list', ids: new Set([A]) } });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]).toEqual([expect.any(Number)]);
  });

  it('says it could not read the list, with what to do, when the call fails or answers with something else, and never throws', async () => {
    const calls = [
      vi.fn(async (): Promise<unknown> => {
        throw new Error('network down');
      }),
      vi.fn(async (): Promise<unknown> => ({ mode: 'everything' })),
      vi.fn(async (): Promise<unknown> => undefined),
    ];
    for (const invoke of calls) {
      const read = await readAllowance(invoke);
      expect(read).toMatchObject({
        ok: false,
        code: 'unavailable',
        message: 'The app could not read which semantic models it may use.',
        remedy: expect.stringMatching(/try again/i),
      });
      expect(JSON.stringify(read)).not.toContain('network down');
    }
  });
});
