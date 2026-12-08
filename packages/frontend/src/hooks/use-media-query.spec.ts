import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useMediaQuery } from './use-media-query';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A `matchMedia` whose answer can be changed, the way a window being resized changes it. */
function fakeScreen(initial: boolean) {
  let matches = initial;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return matches;
    },
    media: query,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  }));
  return {
    set: (next: boolean) => {
      matches = next;
      listeners.forEach((listener) => listener());
    },
    listeners: () => listeners.size,
  };
}

describe('useMediaQuery', () => {
  it('is false where the screen cannot be asked, so a page without it keeps its first layout', () => {
    vi.stubGlobal('matchMedia', undefined);
    const { result } = renderHook(() => useMediaQuery('(min-width: 1024px)'));
    expect(result.current).toBe(false);
  });

  it('says whether the screen matches now, and follows it when it changes', () => {
    const screen = fakeScreen(true);
    const { result } = renderHook(() => useMediaQuery('(min-width: 1024px) and (max-width: 1719px)'));
    expect(result.current).toBe(true);
    act(() => screen.set(false));
    expect(result.current).toBe(false);
    act(() => screen.set(true));
    expect(result.current).toBe(true);
  });

  it('stops listening when the page that asked is gone', () => {
    const screen = fakeScreen(false);
    const { unmount } = renderHook(() => useMediaQuery('(min-width: 1024px)'));
    expect(screen.listeners()).toBe(1);
    unmount();
    expect(screen.listeners()).toBe(0);
  });
});
