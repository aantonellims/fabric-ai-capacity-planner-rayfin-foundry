import { afterEach, describe, expect, it, vi } from 'vitest';

import { forgetEventsConnection, getClockOffsetMs } from './events-connection';
import { measureClockOffsetMs } from './events-source';

const measure = vi.mocked(measureClockOffsetMs);

afterEach(() => {
  measure.mockReset();
  measure.mockResolvedValue(null);
  forgetEventsConnection();
});

describe('getClockOffsetMs', () => {
  it('measures once and remembers what it found, however many ask, and even together', async () => {
    measure.mockResolvedValue(1_060);
    const [a, b] = await Promise.all([getClockOffsetMs(), getClockOffsetMs()]);
    expect([a, b]).toEqual([1_060, 1_060]);
    await expect(getClockOffsetMs()).resolves.toBe(1_060);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('does not remember a failure to measure: the next ask measures again', async () => {
    measure.mockResolvedValueOnce(null).mockResolvedValueOnce(-300);
    await expect(getClockOffsetMs()).resolves.toBeNull();
    await expect(getClockOffsetMs()).resolves.toBe(-300);
    await expect(getClockOffsetMs()).resolves.toBe(-300);
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('measures again after the connection is forgotten, as a new page load would', async () => {
    measure.mockResolvedValueOnce(100).mockResolvedValueOnce(200);
    await expect(getClockOffsetMs()).resolves.toBe(100);
    forgetEventsConnection();
    await expect(getClockOffsetMs()).resolves.toBe(200);
  });
});
