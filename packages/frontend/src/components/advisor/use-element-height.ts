import { useLayoutEffect, useState, type RefObject } from 'react';

/** The rendered height of an element, kept up to date. Null until it is measured, and where ResizeObserver is missing. */
export function useElementHeight(ref: RefObject<HTMLElement | null>): number | null {
  const [height, setHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    // The observer reports the first size as soon as the element is laid out.
    const observer = new ResizeObserver(() => setHeight(Math.round(element.getBoundingClientRect().height)));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  return height;
}
