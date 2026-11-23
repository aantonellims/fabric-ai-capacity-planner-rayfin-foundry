import { describe, expect, it } from 'vitest';

import { withSource } from './source.context';

describe('withSource', () => {
  it('puts the name of the source where an explanation says so, capitalised at the start of a sentence', () => {
    expect(withSource('{Source}: the load. See {source} for more.', 'capacity-metrics')).toBe('The Capacity Metrics app: the load. See the Capacity Metrics app for more.');
    expect(withSource('{Source}: the load. See {source} for more.', 'fuam')).toBe('FUAM: the load. See FUAM for more.');
  });

  it('puts it in every place, and leaves a text without the words as it is', () => {
    expect(withSource('{source} and {source}', 'fuam')).toBe('FUAM and FUAM');
    expect(withSource('Nothing to replace.', 'fuam')).toBe('Nothing to replace.');
  });
});
