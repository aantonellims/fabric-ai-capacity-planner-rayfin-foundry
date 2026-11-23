import { act, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useElementHeight } from './use-element-height';

class FakeObserver {
  static instances: FakeObserver[] = [];
  observe = vi.fn();
  disconnect = vi.fn();
  constructor(public callback: () => void) {
    FakeObserver.instances.push(this);
  }
}

function Probe() {
  const ref = useRef<HTMLDivElement>(null);
  const height = useElementHeight(ref);
  return <div ref={ref} data-testid="box" data-height={height ?? 'none'} />;
}

describe('useElementHeight', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    FakeObserver.instances = [];
  });

  it('reports the height when the element is first laid out and whenever it changes', () => {
    vi.stubGlobal('ResizeObserver', FakeObserver);
    const size = { height: 72 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => size as DOMRect);

    const { unmount } = render(<Probe />);
    const observer = FakeObserver.instances[0];
    expect(observer.observe).toHaveBeenCalledWith(screen.getByTestId('box'));
    expect(screen.getByTestId('box')).toHaveAttribute('data-height', 'none');

    act(() => observer.callback());
    expect(screen.getByTestId('box')).toHaveAttribute('data-height', '72');

    size.height = 120.4;
    act(() => observer.callback());
    expect(screen.getByTestId('box')).toHaveAttribute('data-height', '120');

    unmount();
    expect(observer.disconnect).toHaveBeenCalled();
  });

  it('stays unmeasured where ResizeObserver does not exist', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    render(<Probe />);
    expect(screen.getByTestId('box')).toHaveAttribute('data-height', 'none');
  });
});
