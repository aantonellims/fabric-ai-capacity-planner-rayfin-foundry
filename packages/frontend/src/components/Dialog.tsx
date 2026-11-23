import { clsx } from 'clsx';
import { X } from 'lucide-react';
import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

import { Button } from '@/components/ui';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A modal dialog on the native <dialog> element: the browser keeps focus inside it, makes the page behind
 * inert and closes it on Escape. Where showModal is missing (older browsers, jsdom) it falls back to an open
 * dialog and keeps Tab inside itself. Focus starts on the title and returns to what opened the dialog.
 *
 * The content is only mounted while the dialog is open, so it starts fresh every time.
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const dialog = dialogRef.current;
    if (!dialog) return undefined;

    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    titleRef.current?.focus();

    return () => {
      if (dialog.open) {
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      }
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);

  if (!open) return null;

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    const dialog = event.currentTarget;
    const native = typeof dialog.showModal === 'function';
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab' || native) return;

    const focusable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === titleRef.current || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      // The browser's own Escape handling would close the element without telling React.
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={onKeyDown}
      className={clsx(
        'fixed inset-0 z-50 m-auto h-fit max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-2xl overflow-hidden rounded-xl bg-transparent p-0 shadow-xl backdrop:bg-black/50',
        className
      )}
    >
      {/* The border sits on this box, not on the dialog, so the content is exactly as tall as the dialog and never scrolls it. */}
      <div className="flex max-h-[calc(100dvh-2rem)] flex-col rounded-xl border border-border bg-card text-card-foreground">
        <header className="flex items-start justify-between gap-300 border-b border-border px-400 py-300">
          <div className="min-w-0">
            <h2
              id={titleId}
              ref={titleRef}
              tabIndex={-1}
              className="font-heading text-400 leading-400 font-semibold outline-none"
            >
              {title}
            </h2>
            {description ? (
              <p id={descriptionId} className="mt-100 text-200 leading-200 text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
          <Button variant="ghost" size="sm" aria-label="Close dialog" onClick={onClose}>
            <X aria-hidden="true" className="icon-size-200" />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-400 [color-scheme:light] dark:[color-scheme:dark]">{children}</div>
      </div>
    </dialog>
  );
}
