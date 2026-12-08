import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { INTERACTIVE_TAIL_TIMEPOINTS, MATERIAL_SPIKE_SHARE_PCT } from '@/lib/planner/constants';

import { MethodView } from './MethodView';

/** What the Method tab says about the engine must be what the engine does: the figures here are the ones in the code. */
const text = () => render(<MethodView />).container.textContent ?? '';

/** A file of the repository, as the guide and the readme are read by the people who deploy it. */
const repoFile = (path: string) => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../..', path), 'utf8');

describe('the Method tab, on the throttling rule', () => {
  it('states the interactive tail with its figure, where it comes from, what Microsoft Learn does not say, and the fit that decides it', () => {
    const method = text();
    expect(method).toContain(`${INTERACTIVE_TAIL_TIMEPOINTS} timepoints of the interactive use`);
    expect(method).toContain('5.5 timepoints of the interactive use');
    expect(method).toContain('Microsoft Learn gives the five minutes but not where the first tenth of an operation falls');
    expect(method).toContain('(10 − 1) ÷ 2 = 4.5');
    expect(method).toContain('(10 + 1) ÷ 2 = 5.5');
    expect(method).toContain('two capacities of different size');
    expect(method).toContain('at least 3 hours after the capacity last went over 100%');
    expect(method).toContain('0.276 × the interactive use');
    expect(method).toContain('0.046 × interactive');
    expect(method).toContain('cannot separate the tail from the debt (R² 0.45 to 0.80)');
    expect(method).toContain('matters only when the next 10 minutes are almost used up');
    expect(method).not.toContain('keeps 4.5');
    expect(method).not.toContain('the one capacity it was run on');
  });

  it('says that the replay of the whole rule was made with the earlier figure and has not been repeated', () => {
    const method = text();
    expect(method).toContain('with the earlier figure of 4.5');
    expect(method).toContain('has not been repeated with 5.5');
  });

  it('says that a background operation’s use repeats in each timepoint, not that all of it lands in the next hour', () => {
    const method = text();
    expect(method).toContain('what it uses in a timepoint repeats in each of the next ones');
    expect(method).not.toContain('all it uses now is scheduled into the next hour');
  });
});

describe('the guide and the readme, on the interactive tail', () => {
  const usage = repoFile('docs/usage.md');

  it('state the figure the engine counts, that it is fitted and not Microsoft’s, the fit with its calm readings, and the reading that fitted worse', () => {
    expect(usage).toContain(`interactive use counts ${INTERACTIVE_TAIL_TIMEPOINTS} timepoints of its 5 minutes`);
    expect(usage).toContain("The 5.5 is the planner's fitted reading, not a figure Microsoft gives");
    expect(usage).toContain('(10 + 1) ÷ 2 = 5.5');
    expect(usage).toContain('two capacities of different size');
    expect(usage).toContain('at least 3 hours after the capacity last went over 100%');
    expect(usage).toContain('1.00 × background + 0.276 × interactive');
    expect(usage).toContain('1.00 × background + 0.046 × interactive');
    expect(usage).toContain('where 4.5 (0.225 and 0.0375) fits worse');
    expect(usage).toContain('cannot separate the tail from the debt (R² 0.45 to 0.80)');
    expect(usage).toContain('that replay has not been repeated with 5.5');
    expect(usage).not.toContain('keeps 4.5');
    expect(usage).not.toContain('nearer 5.5 on one capacity');
    expect(repoFile('README.md')).toContain('interactive tail (5.5 timepoints) fitted on the throttling levels FUAM records for two capacities');
  });

  it('say, as the Method tab does, that a background operation’s use repeats in each timepoint, not that all of it lands in the next hour', () => {
    expect(repoFile('docs/usage.md')).toContain('what it uses in a timepoint repeats in each of the next ones');
    expect(repoFile('docs/usage.md')).not.toContain('all it uses now is scheduled into the next hour');
  });
});

describe('the Method tab, on the random days', () => {
  it('says the days are drawn from a seed saved with the scenario, so the same file is the same forecast, and why a what-if is smooth', () => {
    const method = text();
    expect(method).toContain('drawn from a seed saved with the scenario');
    expect(method).toContain('the same scenario file gives the same forecast');
    expect(method).toContain('a what-if moves the forecast by the setting');
  });

  it('states the error between two forecasts as a share of the AI’s own peak, not as a fixed number of points, and the marker it gives', () => {
    const method = text();
    expect(method).toContain('4% of the AI’s own peak');
    expect(method).toContain('about ±2 points at 100 days for an AI that peaks at half the capacity');
    expect(method).toContain('within twice that of the ceiling is marked borderline');
    expect(method).not.toContain('Between random seeds the planning peak varies by about ±2 points at 100 days, which is small');
  });
});

describe('the Method tab, on the readings above 500% of the capacity', () => {
  it('says what they are, where the app says how many and what they hold, and that the share of material is the one the code uses', () => {
    const method = text();
    expect(method).toContain('what Microsoft bills when a capacity is paused');
    expect(method).toContain('real consumption, used earlier');
    expect(method).toContain(`${MATERIAL_SPIKE_SHARE_PCT}% or more is called material`);
    expect(method).toContain('When they are material, step 2 offers a baseline that keeps that consumption');
    expect(method).not.toContain('Step 2 then offers a baseline');
  });

  it('says how the baseline that keeps them is made, and that the choice is the admin’s', () => {
    const method = text();
    expect(method).toContain('spread evenly over the 24 hours of the day it was read in');
    expect(method).toContain('an hour it never ran in the days you picked gets the spread alone');
    expect(method).toContain('the one that leaves them out is the default');
    expect(method).toContain('say which of the two baselines they use');
  });
});
