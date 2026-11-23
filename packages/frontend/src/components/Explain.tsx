import { clsx } from 'clsx';
import { Info } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

import { useDataSource, withSource } from '@/hooks/source.context';
import { placeTip, tipMaxWidth } from '@/lib/explain/place';
import { KIND_LABEL, type Explanation, type ExplanationKind } from '@/lib/explain/types';

/** Tells the other open explanations to close, so there is never more than one on screen. */
const OPEN_EVENT = 'explain:open';
/** An explanation stays this long after the pointer leaves, so the pointer can move onto it to read it. */
const LINGER_MS = 160;

const KIND_CLASS: Record<ExplanationKind, string> = {
  measured: 'bg-success/15 text-success',
  input: 'bg-muted text-foreground',
  assumed: 'bg-warning/15 text-warning',
  calculated: 'bg-muted text-muted-foreground',
  published: 'bg-accent text-accent-foreground',
};

/**
 * Opens on hover and on focus, stays open once clicked or tapped (until the next click, a key press or Escape),
 * and closes on Escape, on a press elsewhere, and when another explanation opens.
 */
function useTip<T extends HTMLElement>() {
  const id = useId();
  const anchor = useRef<T>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Pressing the figure focuses it before the click: that focus is not a request to show.
  const pressed = useRef(false);
  const pinned = useRef(false);

  const cancel = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);
  const hide = useCallback(() => {
    cancel();
    pinned.current = false;
    setOpen(false);
  }, [cancel]);
  const show = useCallback(() => {
    cancel();
    window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: id }));
    setOpen(true);
  }, [cancel, id]);
  const leave = useCallback(() => {
    if (pinned.current) return;
    cancel();
    timer.current = setTimeout(() => setOpen(false), LINGER_MS);
  }, [cancel]);

  useEffect(() => cancel, [cancel]);

  useEffect(() => {
    if (!open) return undefined;
    const onOther = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== id) hide();
    };
    const onPress = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (anchor.current?.contains(target) || document.getElementById(id)?.contains(target))) return;
      hide();
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    window.addEventListener(OPEN_EVENT, onOther);
    document.addEventListener('pointerdown', onPress);
    document.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener(OPEN_EVENT, onOther);
      document.removeEventListener('pointerdown', onPress);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, id, hide]);

  const trigger = {
    onMouseEnter: show,
    onMouseLeave: leave,
    onPointerDown: () => {
      pressed.current = true;
    },
    onPointerUp: () => {
      pressed.current = false;
    },
    onFocus: () => {
      if (pressed.current) return;
      show();
    },
    onBlur: hide,
    onClick: () => {
      if (pinned.current) {
        hide();
        return;
      }
      pinned.current = true;
      show();
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !open) return;
      // The advisor panel closes on Escape too: this one only closes the explanation.
      event.preventDefault();
      event.stopPropagation();
      hide();
    },
    'aria-describedby': open ? id : undefined,
  };

  return { id, open, anchor, trigger, onBubbleEnter: cancel, onBubbleLeave: leave };
}

/** The words of an explanation: what the figure is, where it comes from, and how it is worked out. */
function TipBubble({
  id,
  tip,
  anchor,
  onEnter,
  onLeave,
}: {
  id: string;
  tip: Explanation;
  anchor: RefObject<HTMLElement | null>;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  // The words that name the data source are put in here, so every explanation says where it really came from.
  const source = useDataSource();
  const say = (text: string) => withSource(text, source);
  // Placed by hand once it can be measured, and again when the page moves under it. It is not React state:
  // the box has nothing to render but its place.
  useLayoutEffect(() => {
    const element = box.current;
    const target = anchor.current;
    if (!element || !target) return undefined;
    const place = () => {
      // An explanation taller than the screen scrolls inside its own box, so none of it is out of reach.
      element.style.maxHeight = `${Math.max(window.innerHeight - 16, 0)}px`;
      element.style.maxWidth = `${tipMaxWidth(window.innerWidth, tip.wide)}px`;
      const spot = placeTip(
        target.getBoundingClientRect(),
        { width: element.offsetWidth, height: element.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight }
      );
      if (spot.maxHeight !== undefined) element.style.maxHeight = `${spot.maxHeight}px`;
      element.style.left = `${spot.left}px`;
      element.style.top = `${spot.top}px`;
      element.dataset.side = spot.side;
      element.style.visibility = 'visible';
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [anchor, tip.wide]);

  return createPortal(
    <div
      ref={box}
      id={id}
      role="tooltip"
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      className="invisible fixed top-0 left-0 z-60 w-max overflow-y-auto overscroll-contain rounded-lg border border-border bg-popover p-300 text-200 leading-300 text-popover-foreground shadow-xl"
    >
      <div className="flex items-start justify-between gap-300">
        <p className="min-w-0 font-semibold text-foreground">{say(tip.what)}</p>
        <span className={clsx('shrink-0 rounded-md px-200 py-100 text-200 leading-200 font-medium whitespace-nowrap', KIND_CLASS[tip.kind])}>
          {KIND_LABEL[tip.kind]}
        </span>
      </div>
      <dl className="mt-200 flex flex-col gap-200">
        <div>
          <dt className="text-muted-foreground">Where it comes from</dt>
          <dd className="whitespace-pre-line text-foreground">{say(tip.source)}</dd>
        </div>
        {tip.how ? (
          <div>
            <dt className="text-muted-foreground">How it is calculated</dt>
            <dd className="whitespace-pre-line text-foreground">{say(tip.how)}</dd>
          </div>
        ) : null}
      </dl>
      {tip.note ? <p className="mt-200 border-t border-border pt-200 whitespace-pre-line text-muted-foreground">{say(tip.note)}</p> : null}
      {tip.action ? (
        <p className="mt-200">
          <a
            href={tip.action.href}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-primary underline underline-offset-2 hover:no-underline dark:text-brand-foreground"
          >
            {tip.action.label}
          </a>
        </p>
      ) : null}
    </div>,
    document.body
  );
}

/**
 * A small “i” beside a label, a sentence or a heading that explains the figures next to it: where each comes
 * from and how it is worked out. A keyboard focuses it, a pointer hovers it, and a tap or click keeps it open.
 */
export function InfoTip({ tip, label, className }: { tip: Explanation; /** What it explains, for a screen reader: “About {label}”. The name of the figure when left out. */ label?: string; className?: string }) {
  const { id, open, anchor, trigger, onBubbleEnter, onBubbleLeave } = useTip<HTMLButtonElement>();
  return (
    <>
      <button
        {...trigger}
        ref={anchor}
        type="button"
        aria-label={`About ${label ?? tip.what}`}
        data-explained="icon"
        className={clsx(
          '-my-200 inline-flex size-600 shrink-0 cursor-help items-center justify-center rounded-full align-middle text-muted-foreground transition-colors hover:text-foreground',
          className
        )}
      >
        <Info aria-hidden="true" className="icon-size-200" />
      </button>
      {open ? <TipBubble id={id} tip={tip} anchor={anchor} onEnter={onBubbleEnter} onLeave={onBubbleLeave} /> : null}
    </>
  );
}

/**
 * A figure that explains itself: hover or focus it to read where it comes from and how it is worked out. A
 * figure that already sits next to an `InfoTip` can pass `tabbable={false}`, so the keyboard meets the
 * explanation once and the pointer can still reach it from the figure.
 */
export function Explain({
  tip,
  children,
  tabbable = true,
  plain = false,
  className,
  style,
}: {
  tip: Explanation;
  children: ReactNode;
  tabbable?: boolean;
  /** No underline: for a region of a chart that explains itself, where there is no text to underline. */
  plain?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const { id, open, anchor, trigger, onBubbleEnter, onBubbleLeave } = useTip<HTMLElement>();
  const look = clsx(
    'cursor-help',
    !plain && 'underline decoration-muted-foreground/60 decoration-dotted underline-offset-4 hover:decoration-foreground',
    className
  );
  return (
    <>
      {tabbable ? (
        <button {...trigger} ref={anchor as RefObject<HTMLButtonElement | null>} type="button" data-explained="value" style={style} className={clsx(look, 'text-left')}>
          {children}
        </button>
      ) : (
        <span {...trigger} ref={anchor as RefObject<HTMLSpanElement | null>} data-explained="value" style={style} className={look}>
          {children}
        </span>
      )}
      {open ? <TipBubble id={id} tip={tip} anchor={anchor} onEnter={onBubbleEnter} onLeave={onBubbleLeave} /> : null}
    </>
  );
}
