import { clsx } from 'clsx';
import { Check, LoaderCircle, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import { Badge, Button } from '@/components/ui';
import type { BaselineFailure } from '@/lib/advisor/baseline';

export type FlowStatus = 'todo' | 'working' | 'done' | 'attention';

const LABEL: Record<FlowStatus, string> = { todo: 'To do', working: 'Working', done: 'Done', attention: 'Needs you' };
const TONE = { todo: 'neutral', working: 'info', done: 'success', attention: 'warning' } as const;

/** One of the numbered steps of the flow: what it is for, where it stands, and its content. */
export function FlowCard({
  id,
  number,
  title,
  status,
  children,
}: {
  id: string;
  number: number;
  title: string;
  status: FlowStatus;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className={clsx(
        'scroll-mt-[calc(var(--app-header-h,6rem)+0.5rem)] rounded-xl border bg-card text-card-foreground',
        status === 'done' ? 'border-success/40' : 'border-border'
      )}
    >
      <header className="flex items-center gap-200 px-400 py-300">
        <span
          aria-hidden="true"
          className={clsx(
            'flex size-600 shrink-0 items-center justify-center rounded-full text-200 leading-200 font-semibold',
            status === 'done'
              ? 'bg-success/15 text-success'
              : status === 'attention'
                ? 'bg-warning/15 text-warning'
                : 'bg-muted text-muted-foreground'
          )}
        >
          {status === 'done' ? (
            <Check className="icon-size-200" />
          ) : status === 'working' ? (
            <LoaderCircle className="icon-size-200 animate-spin" />
          ) : status === 'attention' ? (
            <TriangleAlert className="icon-size-200" />
          ) : (
            number
          )}
        </span>
        <h3 id={`${id}-title`} className="min-w-0 flex-1 font-heading text-400 leading-400 font-semibold">
          <span className="sr-only">Step {number}: </span>
          {title}
        </h3>
        <Badge tone={TONE[status]}>{LABEL[status]}</Badge>
      </header>
      <div className="flex flex-col gap-300 border-t border-border px-400 py-300">{children}</div>
    </section>
  );
}

/** A read that failed, in the admin's words, with what to do about it. */
export function FailureNotice({
  failure,
  actions,
}: {
  failure: Pick<BaselineFailure, 'code' | 'message' | 'remedy'>;
  /** Buttons that go with the explanation, such as "Try again". */
  actions?: ReactNode;
}) {
  const soft = failure.code === 'no-data';
  return (
    <div
      role="alert"
      className={clsx('flex flex-col gap-200 rounded-lg border p-300', soft ? 'border-warning/40 bg-warning/10' : 'border-destructive/40 bg-destructive/10')}
    >
      <p className="flex items-start gap-200 text-300 leading-300 font-medium text-foreground">
        <TriangleAlert aria-hidden="true" className={clsx('icon-size-200 mt-100 shrink-0', soft ? 'text-warning' : 'text-destructive')} />
        {failure.message}
      </p>
      {failure.remedy ? <p className="text-200 leading-300 text-foreground">{failure.remedy}</p> : null}
      {actions ? <div className="flex flex-wrap gap-200">{actions}</div> : null}
    </div>
  );
}

/** What a step says before the admin has chosen a model. */
export function WaitingFor({ children }: { children: ReactNode }) {
  return <p className="text-200 leading-300 text-muted-foreground">{children}</p>;
}

export function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <Button size="sm" onClick={onClick}>
      Try again
    </Button>
  );
}
