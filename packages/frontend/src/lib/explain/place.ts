export interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Placement {
  top: number;
  left: number;
  /** Which side of the figure the explanation sits on. */
  side: 'above' | 'below' | 'right' | 'left';
  /** Set when the explanation is taller than the room above or below the figure and has no room beside it: it scrolls inside this height. */
  maxHeight?: number;
}

/** The widest an explanation grows, in pixels, so a long one wraps instead of running across the page. */
export const TIP_MAX_WIDTH = 352;
/** The widest a long explanation that asks for it (`wide`) grows: fewer lines to read, still well inside a laptop screen. */
export const TIP_WIDE_MAX_WIDTH = 480;
const GAP = 8;
const MARGIN = 8;

/** The widest the explanation may be on a screen of this width. */
export const tipMaxWidth = (viewportWidth: number, wide = false): number =>
  Math.max(Math.min(wide ? TIP_WIDE_MAX_WIDTH : TIP_MAX_WIDTH, viewportWidth - 2 * MARGIN), 0);

/** Less room than this above or below is no use for a box that scrolls: the old placement, over the figure, is kept. */
const MIN_SCROLL_ROOM = 120;

/**
 * Where to put an explanation of `tip` size next to the figure at `anchor`: below it, or above when there is no
 * room below and more above, centred on it and kept inside the screen. An explanation too tall for either goes
 * beside the figure, or, on a screen too narrow for that, takes the larger of the two spaces and scrolls inside it, so
 * that it never covers the figure it explains.
 */
export function placeTip(anchor: Box, tip: Size, viewport: Size): Placement {
  const below = anchor.top + anchor.height + GAP;
  const above = anchor.top - GAP - tip.height;
  const fitsBelow = below + tip.height <= viewport.height - MARGIN;
  const fitsAbove = above >= MARGIN;
  const inView = (top: number): number => Math.min(Math.max(top, MARGIN), Math.max(viewport.height - MARGIN - tip.height, MARGIN));
  const centre = anchor.left + anchor.width / 2;
  const centred = Math.min(Math.max(centre - tip.width / 2, MARGIN), Math.max(viewport.width - MARGIN - tip.width, MARGIN));
  if (fitsBelow) return { top: inView(below), left: centred, side: 'below' };
  if (fitsAbove) return { top: inView(above), left: centred, side: 'above' };

  const middle = inView(anchor.top + anchor.height / 2 - tip.height / 2);
  const rightEdge = anchor.left + anchor.width + GAP;
  if (rightEdge + tip.width <= viewport.width - MARGIN) return { top: middle, left: rightEdge, side: 'right' };
  const leftEdge = anchor.left - GAP - tip.width;
  if (leftEdge >= MARGIN) return { top: middle, left: leftEdge, side: 'left' };

  const roomBelow = viewport.height - MARGIN - below;
  const roomAbove = anchor.top - GAP - MARGIN;
  if (Math.max(roomBelow, roomAbove) >= MIN_SCROLL_ROOM) {
    if (roomBelow >= roomAbove) return { top: below, left: centred, side: 'below', maxHeight: Math.floor(roomBelow) };
    const height = Math.floor(roomAbove);
    return { top: anchor.top - GAP - height, left: centred, side: 'above', maxHeight: height };
  }
  // Nothing fits when the screen is shorter than the explanation: keep its top in view.
  return { top: inView(below), left: centred, side: 'below' };
}
