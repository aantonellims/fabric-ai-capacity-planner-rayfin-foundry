import { describe, expect, it } from 'vitest';

import { placeTip, tipMaxWidth, TIP_MAX_WIDTH, TIP_WIDE_MAX_WIDTH } from './place';

const viewport = { width: 1000, height: 700 };
const tip = { width: 300, height: 120 };

describe('placeTip', () => {
  it('puts the explanation below the figure, centred on it', () => {
    const spot = placeTip({ top: 100, left: 400, width: 100, height: 20 }, tip, viewport);
    expect(spot).toEqual({ side: 'below', top: 128, left: 300 });
  });

  it('flips above when there is no room below and more above', () => {
    const spot = placeTip({ top: 640, left: 400, width: 100, height: 20 }, tip, viewport);
    expect(spot.side).toBe('above');
    expect(spot.top).toBe(640 - 8 - 120);
  });

  it('keeps it inside the screen at either edge', () => {
    expect(placeTip({ top: 100, left: 0, width: 20, height: 20 }, tip, viewport).left).toBe(8);
    expect(placeTip({ top: 100, left: 990, width: 10, height: 20 }, tip, viewport).left).toBe(1000 - 8 - 300);
  });

  it('keeps the top in view when the screen is shorter than the explanation', () => {
    const spot = placeTip({ top: 50, left: 400, width: 100, height: 20 }, { width: 300, height: 900 }, viewport);
    expect(spot.top).toBe(8);
  });

  it('goes beside the figure, not over it, when it fits neither above nor below', () => {
    const tall = { width: 300, height: 603 };
    expect(placeTip({ top: 300, left: 400, width: 24, height: 24 }, tall, { width: 1000, height: 900 })).toEqual({ side: 'right', left: 432, top: 10.5 });
    expect(placeTip({ top: 300, left: 900, width: 24, height: 24 }, tall, { width: 1000, height: 900 })).toEqual({ side: 'left', left: 592, top: 10.5 });
  });

  it('on a screen too narrow for that, takes the larger of the two spaces and scrolls inside it', () => {
    const phone = { width: 390, height: 844 };
    const tall = { width: 344, height: 723 };
    expect(placeTip({ top: 420, left: 100, width: 24, height: 24 }, tall, phone)).toEqual({ side: 'above', left: 8, top: 8, maxHeight: 404 });
    expect(placeTip({ top: 100, left: 100, width: 24, height: 24 }, tall, phone)).toEqual({ side: 'below', left: 8, top: 132, maxHeight: 704 });
  });

  it('keeps the old placement, over the figure, when neither space has room to scroll in', () => {
    const spot = placeTip({ top: 90, left: 100, width: 24, height: 24 }, { width: 344, height: 500 }, { width: 390, height: 200 });
    expect(spot).toEqual({ side: 'below', left: 8, top: 8 });
  });
});

describe('tipMaxWidth', () => {
  it('is the readable width on a wide screen and the screen less its margins on a narrow one', () => {
    expect(tipMaxWidth(1440)).toBe(TIP_MAX_WIDTH);
    expect(tipMaxWidth(360)).toBe(344);
  });

  it('is wider for a long explanation that asks for it, and never wider than the screen less its margins', () => {
    expect(tipMaxWidth(1440, true)).toBe(TIP_WIDE_MAX_WIDTH);
    expect(TIP_WIDE_MAX_WIDTH).toBeGreaterThan(TIP_MAX_WIDTH);
    expect(tipMaxWidth(360, true)).toBe(344);
  });
});
