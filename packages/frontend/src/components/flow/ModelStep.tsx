import { LoaderCircle, Search, X } from 'lucide-react';
import { useId, useMemo, useState, type FormEvent } from 'react';

import { Explain, InfoTip } from '@/components/Explain';
import { DataSourceChoice } from '@/components/flow/DataSourceChoice';
import { FailureNotice, RetryButton } from '@/components/flow/FlowCard';
import { Button, SelectField } from '@/components/ui';
import type { FlowApi } from '@/hooks/use-flow';
import { skuByName, sourceName } from '@/lib/advisor/baseline';
import type { FindModelsResult } from '@/lib/advisor/contracts';
import { explainSku } from '@/lib/explain/capacity';
import { explainModelCount, explainModelLimit } from '@/lib/explain/models';
import { LIMITS, SKUS, skuLabel } from '@/lib/planner/constants';

/** How many models the list shows at once, so a tenant with hundreds does not become a wall of rows. */
const MAX_SHOWN = 40;

type Lookup = { status: 'idle' } | { status: 'searching' } | { status: 'done'; result: FindModelsResult };

type ModelFlow = Pick<
  FlowApi,
  | 'source'
  | 'setSource'
  | 'catalog'
  | 'retryCatalog'
  | 'selected'
  | 'select'
  | 'deselect'
  | 'canSelectMore'
  | 'findModel'
  | 'addFound'
  | 'capacity'
  | 'sku'
  | 'needsCapacity'
  | 'setCapacity'
>;

const matches = (text: string, query: string) => text.toLowerCase().includes(query);

/** What step 1 says when the app has no list of models it may read: it reads none, and who can change that. */
const NOT_CONFIGURED_NOTICE = {
  code: 'error' as const,
  message: 'This app is not set up to read any semantic model.',
  remedy:
    'The person who deployed it has not said which models it may read, so it reads none. Ask them to deploy it again with the models it may read (--allowed-models in a terminal, allowed_model_ids in the notebook), or with every model if that is what is meant (--allow-all-models, or allow_all_models in the notebook).',
};

function ModelLookup({ flow, restricted }: { flow: Pick<ModelFlow, 'findModel' | 'addFound' | 'selected'>; restricted: boolean }) {
  const inputId = useId();
  const [text, setText] = useState('');
  const [lookup, setLookup] = useState<Lookup>({ status: 'idle' });

  const find = async (event: FormEvent) => {
    event.preventDefault();
    const query = text.trim();
    if (query === '') return;
    setLookup({ status: 'searching' });
    try {
      setLookup({ status: 'done', result: await flow.findModel(query) });
    } catch {
      setLookup({
        status: 'done',
        result: { ok: false, code: 'error', message: 'The lookup stopped unexpectedly.', remedy: 'Try again in a moment.' },
      });
    }
  };

  const models = lookup.status === 'done' && lookup.result.ok ? lookup.result.models.filter((m) => /semantic|dataset/i.test(m.type)) : [];

  return (
    <details className="group rounded-lg border border-border">
      <summary className="cursor-pointer rounded-lg px-300 py-200 text-200 leading-300 font-medium hover:bg-hover">
        Not in the list? Look it up by link or name
      </summary>
      <div className="flex flex-col gap-200 border-t border-border p-300">
        {restricted ? (
          <p className="text-200 leading-300 text-muted-foreground">
            This app may read only the models its owner allowed: another model is refused, whether it is looked up by link, id or name.
          </p>
        ) : null}
        <form onSubmit={(event) => void find(event)} className="flex flex-col gap-100">
          <label htmlFor={inputId} className="text-200 leading-200 font-medium text-foreground">
            Link, id or name of the semantic model
          </label>
          <div className="flex gap-200">
            <input
              id={inputId}
              type="text"
              value={text}
              maxLength={600}
              onChange={(event) => setText(event.target.value)}
              placeholder="Paste the link from the Fabric portal"
              className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-card px-300 text-300 text-foreground placeholder:text-muted-foreground"
            />
            <Button type="submit" disabled={text.trim() === '' || lookup.status === 'searching'}>
              Find
            </Button>
          </div>
        </form>
        <div aria-live="polite" className="flex flex-col gap-200 empty:hidden">
          {lookup.status === 'searching' ? (
            <p className="flex items-center gap-200 text-200 leading-300 text-muted-foreground">
              <LoaderCircle aria-hidden="true" className="icon-size-200 animate-spin" />
              Looking…
            </p>
          ) : null}
          {lookup.status === 'done' && !lookup.result.ok ? (
            <FailureNotice failure={{ code: 'error', message: lookup.result.message, remedy: lookup.result.remedy }} />
          ) : null}
          {lookup.status === 'done' && lookup.result.ok && models.length === 0 ? (
            <p className="text-200 leading-300 text-muted-foreground">{lookup.result.note ?? 'No semantic model matched that.'}</p>
          ) : null}
          {models.length > 0 ? (
            <ul aria-label="Models found" className="flex flex-col gap-100">
              {models.map((found) => {
                const chosen = flow.selected.some((m) => m.id === found.artifactId.toLowerCase());
                return (
                  <li key={found.artifactId} className="flex items-center gap-200">
                    <span className="min-w-0 flex-1 text-300 leading-300">
                      <span className="block truncate font-medium">{found.name}</span>
                      <span className="block truncate text-200 text-muted-foreground">{found.workspaceName ?? 'Unknown workspace'}</span>
                    </span>
                    <Button
                      size="sm"
                      disabled={chosen}
                      aria-label={`Add ${found.name}`}
                      onClick={() => void flow.addFound({ artifactId: found.artifactId, name: found.name, workspaceName: found.workspaceName })}
                    >
                      {chosen ? 'Added' : 'Add'}
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </div>
    </details>
  );
}

/** Step 1: choose the semantic models. Everything after it follows from the choice. */
export function ModelStep({ flow, onEnterByHand }: { flow: ModelFlow; onEnterByHand: () => void }) {
  const filterId = useId();
  const [query, setQuery] = useState('');
  const { catalog, selected, capacity, sku, needsCapacity, canSelectMore, source } = flow;
  const from = sourceName(source);
  const From = sourceName(source, true);

  const data = catalog.status === 'ready' ? catalog.catalog : null;
  const allowance = data?.allowance ?? null;
  // The app reads no model while its allow-list is not set: there is nothing to list, search or look up.
  const readsNone = allowance?.mode === 'not-configured';
  const allowedCount = allowance?.mode === 'list' ? allowance.ids.size : null;
  const capacityNames = useMemo(() => new Map((data?.capacities ?? []).map((c) => [c.id, c.name])), [data]);
  const capacityName = (id: string) => capacityNames.get(id) ?? 'unknown capacity';
  const established = selected.find((m) => m.capacityId !== '')?.capacityId;
  const unplaced = selected.filter((m) => m.capacityId === '');

  const wanted = query.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!data) return [];
    if (wanted === '') return data.models;
    return data.models.filter((m) => matches(`${m.name} ${m.workspaceName} ${capacityNames.get(m.capacityId) ?? ''}`, wanted));
  }, [data, wanted, capacityNames]);
  const shown = visible.slice(0, MAX_SHOWN);

  return (
    <>
      <p className="text-200 leading-300 text-muted-foreground">
        Choose the semantic models you want to enable talk-to-your-data on. The capacity they run on, and how busy it is, are found for you.
      </p>

      <DataSourceChoice source={source} onChange={flow.setSource} />

      {catalog.status === 'loading' ? (
        <p role="status" className="flex items-center gap-200 text-200 leading-300 text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="icon-size-200 animate-spin" />
          Reading the models from {from}…
        </p>
      ) : null}

      {catalog.status === 'failed' ? <FailureNotice failure={catalog.failure} actions={<RetryButton onClick={flow.retryCatalog} />} /> : null}

      {readsNone ? <FailureNotice failure={NOT_CONFIGURED_NOTICE} /> : null}

      {selected.length > 0 ? (
        <ul aria-label="Chosen models" className="flex flex-wrap gap-100">
          {selected.map((model) => (
            <li key={model.id}>
              <span className="inline-flex max-w-full items-center gap-100 rounded-md bg-accent py-100 pr-100 pl-200 text-200 leading-200 font-medium text-accent-foreground">
                <span className="truncate">{model.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${model.name}`}
                  onClick={() => flow.deselect(model.id)}
                  className="inline-flex size-400 shrink-0 items-center justify-center rounded-sm hover:bg-hover"
                >
                  <X aria-hidden="true" className="icon-size-100" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {capacity ? (
        <p className="text-200 leading-300 text-foreground">
          Runs on <strong className="font-semibold">{capacity.name}</strong>
          {sku ? (
            <>
              {' '}
              · <SizeFigure name={sku.name} source={sku.source} />
            </>
          ) : null}
          {capacity.state ? <> · {capacity.state}</> : null}
          {capacity.region ? <> · {capacity.region}</> : null}
        </p>
      ) : null}

      {needsCapacity && data ? (
        <div className="flex flex-col gap-200">
          <div className="flex flex-col gap-200 rounded-lg border border-warning/40 bg-warning/10 p-300 text-200 leading-300 text-foreground">
            <p>
              <strong className="font-semibold">The planner sizes Fabric capacities.</strong> If this model’s workspace is on Premium Per User or on shared
              capacity, there is no Fabric capacity to size here: take the model out. Otherwise {from} has not seen it yet: say which Fabric capacity it runs on.
            </p>
            <div>
              <Button size="sm" onClick={() => unplaced.forEach((model) => flow.deselect(model.id))}>
                {unplaced.length > 1 ? 'Remove these models' : 'Remove this model'}
              </Button>
            </div>
          </div>
          <SelectField
            label={`${From} does not list this model. Which capacity does it run on?`}
            value=""
            onChange={(id) => {
              if (id !== '') flow.setCapacity(id);
            }}
            options={[
              { value: '', label: 'Choose a capacity…' },
              ...data.capacities
                .filter((c) => established === undefined || c.id === established)
                .map((c) => ({ value: c.id, label: `${c.name}${c.sku ? ` · ${c.sku}` : ''}` })),
            ]}
          />
        </div>
      ) : null}

      {data && !readsNone ? (
        <div className="flex flex-col gap-100">
          {allowedCount !== null ? (
            <p className="text-200 leading-300 text-muted-foreground">
              This app may read only the {allowedCount === 1 ? 'model' : `${allowedCount} models`} its owner allowed. Only {allowedCount === 1 ? 'that one is' : 'those are'} listed.
            </p>
          ) : null}
          <label htmlFor={filterId} className="text-200 leading-200 font-medium text-foreground">
            Find a model
          </label>
          <div className="relative">
            <Search aria-hidden="true" className="icon-size-200 pointer-events-none absolute top-1/2 left-300 -translate-y-1/2 text-muted-foreground" />
            <input
              id={filterId}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Name, workspace or capacity"
              className="h-9 w-full rounded-lg border border-input bg-card pr-300 pl-700 text-300 text-foreground placeholder:text-muted-foreground"
            />
          </div>
          <div data-explains="" className="flex items-start gap-100">
            <p aria-live="polite" className="min-w-0 flex-1 text-200 leading-200 text-muted-foreground">
              {data.models.length === 0
                ? allowedCount !== null
                  ? `${From} lists none of the ${allowedCount} ${allowedCount === 1 ? 'model' : 'models'} this app may read. If one was only just created, look it up by link or id below.`
                  : `${From} lists no semantic models.`
                : visible.length === 0
                  ? 'No model matches.'
                  : visible.length > shown.length
                    ? `Showing ${shown.length} of ${visible.length} models. Type to narrow the list.`
                    : `${visible.length} ${visible.length === 1 ? 'model' : 'models'}`}
            </p>
            {data.models.length > 0 ? (
              <InfoTip tip={explainModelCount({ listed: data.models.length, matching: visible.length, shown: shown.length, allowed: allowedCount }, source)} />
            ) : null}
          </div>

          {!canSelectMore ? (
            <p role="status" className="text-200 leading-200 text-muted-foreground">
              The plan holds up to {LIMITS.maxWorkloads} models. Remove one to add another. <InfoTip tip={explainModelLimit()} />
            </p>
          ) : null}
          {shown.length > 0 ? (
            <ul aria-label="Semantic models" className="max-h-64 overflow-y-auto rounded-lg border border-border p-100">
              {shown.map((model) => {
                const chosen = selected.some((m) => m.id === model.id);
                const otherCapacity = !chosen && established !== undefined && model.capacityId !== established;
                const full = !chosen && !canSelectMore;
                const blocked = otherCapacity || full;
                return (
                  <li key={model.id}>
                    <label
                      className={`flex items-start gap-200 rounded-md px-200 py-100 ${blocked ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-hover'}`}
                      title={
                        otherCapacity
                          ? 'This model runs on another capacity. Plan one capacity at a time.'
                          : full
                            ? `The plan holds up to ${LIMITS.maxWorkloads} models.`
                            : undefined
                      }
                    >
                      <input
                        type="checkbox"
                        checked={chosen}
                        disabled={blocked}
                        onChange={() => (chosen ? flow.deselect(model.id) : flow.select(model))}
                        className="icon-size-200 mt-100 shrink-0 accent-primary"
                      />
                      <span className="min-w-0 text-300 leading-300">
                        <span className={`block truncate font-medium ${blocked ? 'text-muted-foreground' : 'text-foreground'}`}>{model.name}</span>
                        <span className="block truncate text-200 leading-200 text-muted-foreground">
                          {model.workspaceName} · {capacityName(model.capacityId)}
                          {otherCapacity ? ' · another capacity' : ''}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}

      {readsNone ? null : <ModelLookup flow={flow} restricted={allowedCount !== null} />}

      <p className="text-200 leading-300 text-muted-foreground">
        No access to {from}, or planning a new setup?{' '}
        <button type="button" onClick={onEnterByHand} className="font-medium text-primary underline underline-offset-2 hover:no-underline dark:text-brand-foreground">
          Enter the numbers by hand
        </button>
        .
      </p>
    </>
  );
}

function skuLabelOf(name: string): string {
  const sku = skuByName(name);
  return sku ? skuLabel(sku) : name;
}

/** The size of the capacity as a figure that explains itself. */
function SizeFigure({ name, source }: { name: string; source: 'fabric' | 'metrics' | 'picked' }) {
  const size = SKUS.find((s) => s.name === name);
  return size ? <Explain tip={explainSku(size, source)}>{skuLabelOf(name)}</Explain> : <>{skuLabelOf(name)}</>;
}
