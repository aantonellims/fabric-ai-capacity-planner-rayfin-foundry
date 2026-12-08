import { Lock } from 'lucide-react';

import { InfoTip } from '@/components/Explain';
import { Button, Card } from '@/components/ui';
import type { PlannerState } from '@/hooks/use-planner';
import type { BaselineMode } from '@/lib/advisor/baseline/mapping';
import { explainPreview } from '@/lib/explain/forecast';
import type { Confidence } from '@/lib/flow/confidence';
import type { Scenario } from '@/lib/planner/types';

import { AssumptionsCard } from './AssumptionsCard';
import { DayChart, MonthChart, SensitivityCard } from './Charts';
import { SkuTable } from './Tables';
import { VerdictBanner } from './VerdictBanner';

function Skeleton() {
  return (
    <div role="status" aria-label="Running the first forecast" className="flex flex-col gap-400">
      <div className="h-48 animate-pulse rounded-xl border border-border bg-card" />
      <div className="grid gap-300 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-32 animate-pulse rounded-xl border border-border bg-card" />
        ))}
      </div>
      <div className="h-96 animate-pulse rounded-xl border border-border bg-card" />
    </div>
  );
}

export function ResultsPanel({
  scenario,
  planner,
  preview = null,
  previewAction = null,
  confidence,
  onFocus,
  onCalibrate,
  onMethod,
  onCountAgent,
  loadMode = null,
  loadDay = null,
}: {
  scenario: Scenario;
  planner: PlannerState;
  /** Why the forecast cannot be relied on yet. While it is set, the forecast is shown greyed out and cannot be used. */
  preview?: string | null;
  /** Takes the admin to what the preview is waiting for. */
  previewAction?: { label: string; onClick: () => void } | null;
  /** What the forecast rests on, for the badge and the card that explains it. */
  confidence?: Confidence;
  onFocus: (sku: string) => void;
  onCalibrate: () => void;
  onMethod: () => void;
  /** Takes the admin to the choice of counting the data agent's own cost. */
  onCountAgent?: () => void;
  /** Which day of the capacity's history the existing load stands for, when the flow read it from the metrics. */
  loadMode?: BaselineMode | null;
  /** The one day, as it was, the existing load is made of, when the admin chose a single day. */
  loadDay?: string | null;
}) {
  const { plan, pending, issues, error } = planner;

  if (issues.length > 0) {
    return (
      <Card title="Check your inputs" description="The forecast needs these fixed first.">
        <ul role="alert" className="flex list-disc flex-col gap-200 pl-500 text-300 text-foreground">
          {issues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      </Card>
    );
  }

  if (error && !plan) {
    return (
      <Card title="The forecast could not run">
        <p role="alert" className="text-300 text-destructive">
          {error}
        </p>
      </Card>
    );
  }

  if (!plan) return <Skeleton />;

  const forecast = (
    <div className="flex flex-col gap-400" aria-busy={pending}>
      <VerdictBanner
        scenario={scenario}
        plan={plan}
        pending={pending}
        confidence={confidence}
        onCalibrate={onCalibrate}
        onCountAgent={onCountAgent}
      />
      <div className={pending ? 'flex flex-col gap-400 opacity-70 transition-opacity' : 'flex flex-col gap-400 transition-opacity'}>
        <div className="@container">
          <div className="grid gap-400 @4xl:grid-cols-2">
            <DayChart scenario={scenario} plan={plan} onFocus={onFocus} />
            <MonthChart scenario={scenario} plan={plan} loadMode={loadMode} loadDay={loadDay} />
          </div>
        </div>
        <SkuTable scenario={scenario} plan={plan} onFocus={onFocus} />
        {/* Two cards side by side only when the column is as wide as it is on a 1536 px screen; each keeps the height of its own content. */}
        <div className="@container">
          <div className="grid items-start gap-400 @min-[62rem]:grid-cols-2">
            <SensitivityCard plan={plan} />
            <AssumptionsCard
              scenario={scenario}
              plan={plan}
              confidence={confidence}
              onCalibrate={onCalibrate}
              onMethod={onMethod}
            />
          </div>
        </div>
      </div>
    </div>
  );

  if (preview === null) return forecast;

  // Inert keeps the placeholder numbers out of reach of the keyboard and of screen readers, not only out of sight.
  // It is greyed, not faded: text drawn at half strength falls under the contrast a reader needs.
  return (
    <div className="flex flex-col gap-300">
      <div
        role="note"
        className="flex flex-wrap items-center gap-x-300 gap-y-200 rounded-lg border border-warning/40 bg-warning/10 px-300 py-200 text-300 leading-400 text-foreground"
      >
        <Lock aria-hidden="true" className="icon-size-300 shrink-0 text-warning" />
        <span className="min-w-0 flex-1">
          {preview} <InfoTip tip={explainPreview()} label="the greyed-out forecast" />
        </span>
        {previewAction ? (
          <Button size="sm" onClick={previewAction.onClick}>
            {previewAction.label}
          </Button>
        ) : null}
      </div>
      <div inert className="pointer-events-none grayscale select-none">
        {forecast}
      </div>
    </div>
  );
}
