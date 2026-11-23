import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchEventsConnection } from '@/lib/flow/events-source';

import { forgetEventsConnection, useEventsConnection } from './use-events-connection';

const ask = vi.mocked(fetchEventsConnection);
const CONNECTED = { kind: 'connected', database: 'Capacity Utilization' } as const;

beforeEach(() => {
  forgetEventsConnection();
  ask.mockReset();
});

describe('useEventsConnection', () => {
  it('checks first, then says what the app answered', async () => {
    ask.mockResolvedValue(CONNECTED);
    const { result } = renderHook(() => useEventsConnection());
    expect(result.current).toBe('checking');
    await waitFor(() => expect(result.current).toEqual(CONNECTED));
  });

  it('asks once for readers that start together, and not again for a later one', async () => {
    ask.mockResolvedValue(CONNECTED);
    const first = renderHook(() => useEventsConnection());
    const second = renderHook(() => useEventsConnection());
    await waitFor(() => expect(first.result.current).toEqual(CONNECTED));
    await waitFor(() => expect(second.result.current).toEqual(CONNECTED));

    const later = renderHook(() => useEventsConnection());
    expect(later.result.current).toEqual(CONNECTED);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('remembers “not connected”, but asks again after a failure to ask', async () => {
    ask.mockResolvedValueOnce({ kind: 'not-connected', message: '' });
    const notConnected = renderHook(() => useEventsConnection());
    await waitFor(() => expect(notConnected.result.current).toEqual({ kind: 'not-connected', message: '' }));
    expect(renderHook(() => useEventsConnection()).result.current).toEqual({ kind: 'not-connected', message: '' });
    expect(ask).toHaveBeenCalledTimes(1);

    forgetEventsConnection();
    ask.mockResolvedValueOnce({ kind: 'unavailable' }).mockResolvedValueOnce(CONNECTED);
    const unavailable = renderHook(() => useEventsConnection());
    await waitFor(() => expect(unavailable.result.current).toEqual({ kind: 'unavailable' }));
    const retry = renderHook(() => useEventsConnection());
    expect(retry.result.current).toBe('checking');
    await act(async () => undefined);
    await waitFor(() => expect(retry.result.current).toEqual(CONNECTED));
    expect(ask).toHaveBeenCalledTimes(3);
  });
});
