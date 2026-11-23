import { ExternalLink, Info } from 'lucide-react';

import { DISCLAIMER, OFFICIAL_ESTIMATOR } from '@/lib/disclaimer';

/** A link to the official sizing tool. It opens beside the planner, so the plan stays where it is. */
export function EstimatorLink() {
  return (
    <a
      href={OFFICIAL_ESTIMATOR.url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-100 font-medium text-primary underline underline-offset-2 hover:no-underline dark:text-brand-foreground"
    >
      {OFFICIAL_ESTIMATOR.name}
      <ExternalLink aria-hidden="true" className="icon-size-100" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** The strip at the top of every page: what the planner is, and what to use for official sizing. */
export function DisclaimerBar() {
  return (
    <div data-disclaimer="bar" className="border-b border-border bg-muted/70">
      <p className="mx-auto flex max-w-[1600px] items-start gap-200 px-600 py-100 text-200 leading-200 text-muted-foreground">
        <Info aria-hidden="true" className="icon-size-100 mt-100-nudge shrink-0" />
        <span className="min-w-0">
          <strong className="font-semibold text-foreground">{DISCLAIMER.lead}</strong> {DISCLAIMER.accuracy} {DISCLAIMER.official} <EstimatorLink />.
        </span>
      </p>
    </div>
  );
}

/** The full statement, beside a recommendation: it is what someone who screenshots the result carries along. */
export function DisclaimerNote({ className }: { className?: string }) {
  return (
    <p data-disclaimer="note" className={className ?? 'text-200 leading-300 text-muted-foreground'}>
      {DISCLAIMER.statement} <EstimatorLink />.
    </p>
  );
}
