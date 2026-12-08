import { useSyncExternalStore } from 'react';

/** Whether the screen matches a media query, kept up to date. False where `matchMedia` is missing (the DOM of the specs has none). */
export function useMediaQuery(query: string): boolean {
  const available = typeof window !== 'undefined' && typeof window.matchMedia === 'function';
  return useSyncExternalStore(
    (notify) => {
      if (!available) return () => undefined;
      const list = window.matchMedia(query);
      list.addEventListener('change', notify);
      return () => list.removeEventListener('change', notify);
    },
    () => available && window.matchMedia(query).matches,
    () => false
  );
}
