import { Ban, BookOpen, ChevronRight, CircleCheck, LoaderCircle, TriangleAlert, Wrench } from 'lucide-react';

import { Badge } from '@/components/ui';
import type { TraceEntry } from '@/lib/advisor/loop';

import { prettyArguments, traceLabel } from './trace-labels';

function StatusMark({ entry }: { entry: TraceEntry }) {
  switch (entry.status) {
    case 'running':
      return (
        <Badge tone="neutral">
          <LoaderCircle aria-hidden="true" className="icon-size-100 animate-spin" />
          Running
        </Badge>
      );
    case 'failed':
      return (
        <Badge tone="danger">
          <TriangleAlert aria-hidden="true" className="icon-size-100" />
          Failed
        </Badge>
      );
    case 'denied':
      return (
        <Badge tone="danger">
          <Ban aria-hidden="true" className="icon-size-100" />
          Denied
        </Badge>
      );
    case 'done':
      return (
        <span className="flex items-center text-success">
          <CircleCheck aria-hidden="true" className="icon-size-200" />
          <span className="sr-only">Done</span>
        </span>
      );
  }
}

/** One tool the advisor used: a compact line, details on request. */
export function TraceRow({ entry }: { entry: TraceEntry }) {
  const Icon = entry.origin === 'harness' ? BookOpen : Wrench;
  const args = prettyArguments(entry.argsJson);

  return (
    <details className="group rounded-lg border border-border bg-background/60 text-200 leading-300">
      <summary className="flex cursor-pointer list-none items-center gap-200 rounded-lg px-300 py-200 hover:bg-hover [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="icon-size-100 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
        />
        <Icon aria-hidden="true" className="icon-size-200 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{traceLabel(entry)}</span>
        <StatusMark entry={entry} />
      </summary>
      <div className="flex flex-col gap-200 border-t border-border px-300 py-200 text-muted-foreground">
        {entry.note ? <p className="text-foreground">{entry.note}</p> : null}
        {args ? (
          <div className="flex flex-col gap-100">
            <p className="font-medium text-foreground">Arguments</p>
            <pre className="max-h-48 overflow-auto rounded-md bg-muted p-200 font-monospace whitespace-pre-wrap [overflow-wrap:anywhere]">
              {args}
            </pre>
          </div>
        ) : null}
        {entry.resultPreview ? (
          <div className="flex flex-col gap-100">
            <p className="font-medium text-foreground">Result</p>
            <pre className="max-h-48 overflow-auto rounded-md bg-muted p-200 font-monospace whitespace-pre-wrap [overflow-wrap:anywhere]">
              {entry.resultPreview}
            </pre>
          </div>
        ) : null}
        {!entry.note && !args && !entry.resultPreview ? <p>No details.</p> : null}
      </div>
    </details>
  );
}
