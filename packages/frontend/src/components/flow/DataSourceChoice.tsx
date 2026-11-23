import { TriangleAlert } from 'lucide-react';

import { Segmented } from '@/components/ui';
import { BASELINE_SOURCES, SOURCE_CHOICE_LABELS, UNSUPPORTED_NOTICE, type BaselineSourceId } from '@/lib/advisor/baseline';
import { explainDataSource } from '@/lib/explain/models';

const OPTIONS = BASELINE_SOURCES.map((value) => ({ value, label: SOURCE_CHOICE_LABELS[value] }));

/** What is said, wherever the Capacity Metrics app is the source, about reading its model not being a supported use. */
export function UnsupportedSourceNotice({ onUseFuam }: { onUseFuam?: () => void }) {
  return (
    <div role="note" className="flex flex-col gap-100 rounded-lg border border-warning/40 bg-warning/10 p-300">
      <p className="flex items-start gap-200 text-300 leading-300 font-medium text-foreground">
        <TriangleAlert aria-hidden="true" className="icon-size-200 mt-100 shrink-0 text-warning" />
        {UNSUPPORTED_NOTICE}
      </p>
      <p className="text-200 leading-300 text-foreground">
        FUAM is the supported way to read the load and the costs.
        {onUseFuam ? (
          <>
            {' '}
            <button type="button" onClick={onUseFuam} className="font-medium text-primary underline underline-offset-2 hover:no-underline dark:text-brand-foreground">
              Use FUAM
            </button>
            .
          </>
        ) : null}
      </p>
    </div>
  );
}

/** Where the planner reads the models, the load and the costs from: FUAM, or the Capacity Metrics app, said plainly to be unsupported. */
export function DataSourceChoice({ source, onChange }: { source: BaselineSourceId; onChange: (source: BaselineSourceId) => void }) {
  return (
    <div className="flex flex-col gap-200">
      <Segmented legend="Read the models, the load and the costs from" value={source} onChange={onChange} options={OPTIONS} info={explainDataSource(source)} />
      {source === 'capacity-metrics' ? (
        <UnsupportedSourceNotice onUseFuam={() => onChange('fuam')} />
      ) : (
        <p className="text-200 leading-300 text-muted-foreground">
          FUAM holds what its own pipelines loaded. The planner reads it and does not refresh it: step 2 says how recent it is.
        </p>
      )}
    </div>
  );
}
