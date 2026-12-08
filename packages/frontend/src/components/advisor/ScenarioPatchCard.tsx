import { useEffect, useRef } from 'react';

import { InfoTip } from '@/components/Explain';
import { Badge, Button, type Tone } from '@/components/ui';
import type { PatchCardData, PatchCardStatus } from '@/hooks/use-advisor';
import { explainPatch } from '@/lib/explain/advisor';
import { cn } from '@/lib/utils';

import { EvidenceBadge } from './EvidenceBadge';
import { CARD_CLASS, EYEBROW_CLASS } from './styles';

const STATUS: Record<Exclude<PatchCardStatus, 'pending'>, { label: string; tone: Tone }> = {
  accepted: { label: 'Applied', tone: 'success' },
  declined: { label: 'Skipped', tone: 'neutral' },
  failed: { label: 'Not applied', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  unchanged: { label: 'No change needed', tone: 'neutral' },
};

const OUTCOME: Record<Exclude<PatchCardStatus, 'pending'>, string> = {
  accepted: 'Applied. The plan was updated.',
  declined: 'Skipped. The plan was not changed.',
  failed: 'The plan was not changed.',
  cancelled: 'Cancelled. The plan was not changed.',
  unchanged: 'No change needed. The plan already has what this asks for, so nothing was changed.',
};

/** One changed field; a value with its unit ("1,700 CU-s") never wraps in the middle. */
function Change({ text }: { text: string }) {
  return (
    <>
      {text.split(/([\d.,]+ CU-s)/).map((part, index) =>
        index % 2 === 1 ? (
          <span key={index} className="whitespace-nowrap">
            {part}
          </span>
        ) : (
          part
        )
      )}
    </>
  );
}

/** A change the advisor proposes. Nothing happens to the plan until the admin applies it. */
export function ScenarioPatchCard({
  card,
  onDecide,
}: {
  card: PatchCardData;
  onDecide: (accept: boolean) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const pendingOnMount = useRef(card.status === 'pending');
  useEffect(() => {
    // A decision is waiting: bring the keyboard here instead of leaving it on a disabled box.
    if (pendingOnMount.current) ref.current?.focus();
  }, []);

  const status = card.status === 'pending' ? null : STATUS[card.status];

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={`Proposed change: ${card.title}`}
      className={cn(CARD_CLASS, card.status === 'pending' ? 'border-primary' : 'border-border')}
    >
      <div className="flex flex-wrap items-center gap-200">
        <span className={EYEBROW_CLASS}>Proposed change</span>
        <InfoTip tip={explainPatch()} label="the proposed change" />
        <EvidenceBadge level={card.evidenceLevel} />
        {status ? <Badge tone={status.tone}>{status.label}</Badge> : null}
      </div>
      <h3 className="font-heading text-400 leading-400 font-semibold text-foreground">{card.title}</h3>
      <p className="text-300 leading-400 text-muted-foreground">{card.rationale}</p>
      {card.changes.length > 0 && card.status !== 'unchanged' ? (
        <ul data-explains="" aria-label="What changes" className="flex flex-col gap-100 rounded-lg bg-muted/60 p-300 text-300 leading-300">
          {card.changes.map((change) => (
            <li key={change} className="flex gap-200">
              <span aria-hidden="true" className="text-muted-foreground">
                ·
              </span>
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <Change text={change} />
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {card.status === 'pending' ? (
        <div className="flex flex-wrap items-center gap-200">
          <Button variant="primary" onClick={() => onDecide(true)}>
            Apply
          </Button>
          <Button onClick={() => onDecide(false)}>Skip</Button>
          <p className="w-full text-200 leading-200 text-muted-foreground">Nothing changes until you apply it.</p>
        </div>
      ) : (
        <p className="text-200 leading-300 text-muted-foreground">
          {card.status === 'failed' && card.detail ? `Could not apply: ${card.detail}` : OUTCOME[card.status]}
        </p>
      )}
    </section>
  );
}
