import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import sensitivity from '@/queries/sensitivity.json';

// What a reader needs of the layout that no DOM in a spec can measure (the screenshots and checks of the release do that): these keep it from being undone by accident.
const here = dirname(fileURLToPath(import.meta.url));
const source = (file: string) => readFileSync(resolve(here, '..', file), 'utf8');

describe('the charts', () => {
  it('split the title of the axis of "What moves the peak" in lines that fit the narrowest card the chart is given', () => {
    const titles = sensitivity.layer.flatMap((layer) => {
      const axis = (layer.encoding.x as { axis?: { title?: unknown } }).axis;
      return axis?.title === undefined ? [] : [axis.title];
    });
    expect(titles).toHaveLength(4);
    for (const title of titles) {
      expect(Array.isArray(title)).toBe(true);
      expect((title as string[]).length).toBe(2);
      for (const line of title as string[]) expect(line.length).toBeLessThanOrEqual(32);
    }
    expect(new Set(titles.map((title) => JSON.stringify(title))).size).toBe(1);
  });
});

describe('text a reader needs', () => {
  it('is never drawn faded: the days of the history that were only partly read, the models that cannot be chosen and the greyed forecast keep their contrast', () => {
    for (const file of ['components/flow/DayPicker.tsx', 'components/flow/ModelStep.tsx']) expect(source(file), file).not.toMatch(/\bopacity-(?:[1-9]|[1-9]0)\b/);
    // The forecast shown while it is recalculated is faded for a moment, and the greyed one is not: it is desaturated.
    expect(source('components/results/ResultsPanel.tsx')).not.toContain('opacity-50');
    expect(source('components/results/ResultsPanel.tsx')).toContain('grayscale');
    // The partly read days are told apart by a dashed edge.
    expect(source('components/flow/DayPicker.tsx')).toContain('border-dashed');
  });
});

describe('the steps column', () => {
  it('keeps room around its controls, so that the focus ring of one at the edge of the column, which scrolls, is not cut', () => {
    const app = source('App.tsx');
    // A ring is a 2 px outline 2 px away: 8 px of padding on the sides and below clear it, and the negative margin keeps the cards where they were.
    for (const prefix of ['lg', 'min-\\[1720px\\]']) {
      for (const utility of ['px-200', 'pb-200', '-ml-200']) expect(app, `${prefix}:${utility}`).toMatch(new RegExp(`${prefix}:${utility}`));
    }
    expect(app).not.toMatch(/lg:pr-200/);
  });
});
