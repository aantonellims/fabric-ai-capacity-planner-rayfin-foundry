import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { peakNoisePts } from '@/lib/planner/constants';
import { defaultPolicy } from '@/lib/planner/scenario';

import { PolicySection } from './PlanningSections';

describe('the choice of the forecast precision', () => {
  it('states, for each choice, the error the engine works with: about 3, 2 and 1 points', () => {
    render(<PolicySection policy={defaultPolicy()} onChange={() => undefined} />);
    const labels = screen.getAllByRole('option').map((option) => option.textContent);
    expect(labels).toContain('Fast · 40 days · about ±3 pts');
    expect(labels).toContain('Standard · 100 days · about ±2 pts');
    expect(labels).toContain('Precise · 300 days · about ±1 pt');
    for (const [runs, points] of [
      [40, 3],
      [100, 2],
      [300, 1],
    ]) {
      expect(Math.round(peakNoisePts(runs))).toBe(points);
    }
  });
});
