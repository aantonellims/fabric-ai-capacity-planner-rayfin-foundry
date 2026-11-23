import { RotateCcw, Sparkles, X } from 'lucide-react';
import { useEffect, useRef, type KeyboardEvent } from 'react';

import { EstimatorLink } from '@/components/Disclaimer';
import { Button } from '@/components/ui';
import type { AdvisorApi } from '@/hooks/use-advisor';
import type { BaselineSource } from '@/lib/advisor/contracts';
import { DISCLAIMER } from '@/lib/disclaimer';

import { Composer } from './Composer';
import { EvidenceBadge } from './EvidenceBadge';
import { MessageList } from './MessageList';

const SOURCE_LABEL: Record<BaselineSource, string> = {
  manual: 'manual',
  'capacity-metrics': 'Capacity Metrics',
  fuam: 'FUAM',
  csv: 'CSV file',
};

/**
 * The advisor chat. On wide screens it is docked beside the planner, otherwise it slides over it
 * (with a backdrop on small screens). Esc closes it; the caller puts the focus back.
 */
export function AdvisorPanel({ advisor, onClose }: { advisor: AdvisorApi; onClose: () => void }) {
  const { messages, busy, pending, usage, evidenceLevel, loadSource, send, stop, newConversation } = advisor;
  const panel = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const hasPending = pending !== null;
  const hadPending = useRef(hasPending);

  // Opening the panel puts the keyboard in the message box, or on the card that needs a decision.
  useEffect(() => {
    if (!hasPending) input.current?.focus();
    // Only when the panel opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // After a decision the keyboard goes back to the message box.
  useEffect(() => {
    if (hadPending.current && !hasPending) input.current?.focus();
    hadPending.current = hasPending;
  }, [hasPending]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.stopPropagation();
      onClose();
    }
  };

  const sourceText = `${SOURCE_LABEL[loadSource.source]}${loadSource.stale ? ' (stale)' : ''}`;

  return (
    <>
      <div aria-hidden="true" onClick={onClose} className="fixed inset-0 z-30 bg-foreground/30 min-[1024px]:hidden" />
      <aside
        ref={panel}
        aria-label="Advisor"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-border bg-card text-card-foreground shadow-xl dark:[color-scheme:dark] min-[1024px]:max-w-[26rem] min-[1024px]:inset-y-auto min-[1024px]:top-[var(--app-header-h,4.3125rem)] min-[1024px]:bottom-0 min-[1800px]:sticky min-[1800px]:top-[calc(var(--app-header-h,4.3125rem)+1.5rem)] min-[1800px]:right-auto min-[1800px]:bottom-auto min-[1800px]:z-10 min-[1800px]:mt-600 min-[1800px]:mr-600 min-[1800px]:h-[calc(100dvh-var(--app-header-h,4.3125rem)-3rem)] min-[1800px]:w-[26rem] min-[1800px]:shrink-0 min-[1800px]:rounded-xl min-[1800px]:border min-[1800px]:shadow-none"
      >
        <header className="flex items-start gap-200 border-b border-border px-400 py-300">
          <div className="flex min-w-0 flex-1 flex-col gap-100">
            <h2 className="flex items-center gap-200 font-heading text-400 leading-400 font-semibold">
              <Sparkles aria-hidden="true" className="icon-size-300 shrink-0 text-primary dark:text-brand-foreground" />
              Advisor
            </h2>
            <p className="flex flex-wrap items-center gap-x-200 gap-y-100 text-200 leading-200 text-muted-foreground">
              <EvidenceBadge level={evidenceLevel} />
              <span>Existing load: {sourceText}</span>
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={newConversation} disabled={messages.length === 0 && !busy}>
            <RotateCcw aria-hidden="true" className="icon-size-200" />
            New conversation
          </Button>
          <Button size="sm" variant="ghost" aria-label="Close advisor" onClick={onClose}>
            <X aria-hidden="true" className="icon-size-300" />
          </Button>
        </header>

        <MessageList advisor={advisor} onSuggest={(message) => void send(message)} />

        <Composer
          busy={busy}
          blocked={pending !== null}
          usage={usage}
          inputRef={input}
          onSend={(text) => void send(text)}
          onStop={stop}
        />
        <p className="border-t border-border px-300 py-200 text-200 leading-200 text-muted-foreground">
          The advisor can be wrong. {DISCLAIMER.accuracy} {DISCLAIMER.lead} {DISCLAIMER.official} <EstimatorLink />.
        </p>
      </aside>
    </>
  );
}
