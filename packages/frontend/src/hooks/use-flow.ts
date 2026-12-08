/**
 * The model-first flow: the admin chooses the semantic models, and the app does the rest it can do without
 * asking. From the chosen model it finds the capacity, reads that capacity's load and what each model's queries
 * already cost, and sets the average cost of a DAX query from that. What only the admin knows (how many people
 * will ask, and how often) stays with the admin. The forecast itself is computed elsewhere, from the plan this
 * hook writes.
 *
 * The plan stays the one source of truth: the hook writes the workloads, the existing load and the cost per
 * question into it through `applyScenario`, and tells the advisor where they came from, so the advisor's header
 * and the forecast's confidence say the same thing. Reads are keyed by what they were for, so an answer that
 * arrives after the admin moved on is ignored.
 *
 * Numbers someone else set stay theirs. A cost the admin edited, or the advisor measured with probes, is not
 * written over when a later reading arrives; only an explicit choice in step 4 does that. The load the plan
 * holds belongs to one capacity, so it is dropped when the chosen models move to another.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { AdvisorApi } from '@/hooks/use-advisor';
import { useEventsConnection } from '@/hooks/use-events-connection';
import {
  DEFAULT_DAY_CHOICE,
  DEFAULT_SOURCE,
  loadProfile,
  readDays,
  toFabricSku,
  toPlannerBaseline,
  type BaselineFailure,
  type BaselineFetchResult,
  type BaselineMode,
  type BaselineSourceId,
  type DayChoice,
  type LoadProfile,
  type ReadDay,
} from '@/lib/advisor/baseline';
import type { CapacityBaseline, FindModelsResult } from '@/lib/advisor/contracts';
import { probeQualityOf as probeQuality } from '@/lib/advisor/probe-apply';
import { costSignature } from '@/lib/advisor/tools';
import { confidenceOf, type Confidence, type ProbeQuality } from '@/lib/flow/confidence';
import { isAllowed, restrictToAllowed } from '@/lib/flow/allowance';
import { daxSourceOf, evidenceFor, sameDax, type CostValues, type DaxSource, type ImportedLoad, type ModelCost } from '@/lib/flow/evidence';
import {
  calibrationFor,
  costFor,
  daxUsable,
  profileFromHistory,
  scopeHistory,
  type Calibration,
  type CostBasis,
  type CostHistory,
  type HistoryScope,
} from '@/lib/flow/history';
import type { ModelChoice } from '@/lib/flow/models';
import { capacityPatterns, type CapacityPatterns } from '@/lib/flow/patterns';
import { ALL_ACKS, NO_ACKS, readiness, type FlowAcks, type Readiness } from '@/lib/flow/readiness';
import type { CapacityInfo, Catalog, FlowServices } from '@/lib/flow/services';
import { browserOffsetHours } from '@/lib/flow/time';
import { agentCostOf, agentBasisInPlan, modelProfileId, modelWorkloadId, withModelProfile, withModelWorkloads } from '@/lib/flow/workloads';
import { measuredAgentOf, measuredDaxOf } from '@/lib/planner/agent-basis';
import { LIMITS, getSku } from '@/lib/planner/constants';
import { DEFAULT_RLS_EXTRA_PCT, MAX_RLS_EXTRA_PCT, daxFromMean } from '@/lib/planner/dax-cost';
import { daxCostKnown, defaultBaseline, unmeasuredProfile } from '@/lib/planner/scenario';
import type { ParametricProfile, Scenario } from '@/lib/planner/types';

/** Days of the capacity's load the plan is built from: all the Capacity Metrics model keeps, and what FUAM is asked for. */
export const LOAD_DAYS = 14;

export type CatalogState =
  | { status: 'loading' }
  | { status: 'ready'; catalog: Catalog }
  | { status: 'failed'; failure: BaselineFailure };

export type LoadState =
  | { status: 'idle' }
  | { status: 'reading'; done: number; total: number }
  | { status: 'ready'; baseline: CapacityBaseline }
  | { status: 'failed'; failure: BaselineFailure };

export type HistoryState =
  | { status: 'idle' }
  | { status: 'reading' }
  | { status: 'ready'; history: CostHistory }
  | { status: 'failed'; failure: BaselineFailure };

/** What Power BI says about whether a chosen model defines row-level security roles. */
export type SecurityState = { status: 'reading' } | { status: 'known'; rls: boolean } | { status: 'unknown'; reason: string };

/** What the admin accepted about the cost of a query. */
export interface CostChoice {
  /** A sample too thin to rely on was accepted. */
  acceptThin: boolean;
}

/** The days the cost of a query is read from. */
export interface CostDays {
  /** The days picked in step 2, so the cost describes the days the load does, or every day of the history. */
  choice: 'picked' | 'all';
  /**
   * The days picked can limit the cost: FUAM keeps its totals by day, the reading has whole days to pick, and the load was
   * not set in the import dialog. Otherwise the cost is read over every day, and the screen says so.
   */
  available: boolean;
  /** The days picked, in words, when `available`: "Thu 12 Nov", "10 working days (Mon 2 Nov to Fri 13 Nov)". */
  label: string;
  /** The days picked, as "2026-11-12", oldest first, when `available`. */
  dates: string[];
  /** How many days are picked, and the admin's clock (hours added to UTC), when `available`. */
  days: number;
  offsetHours: number;
}

const NO_COST: CostChoice = { acceptThin: false };

type HistoryOutcome = { ok: true; history: CostHistory } | BaselineFailure;

const UNEXPECTED: BaselineFailure = {
  ok: false,
  code: 'error',
  message: 'The read stopped unexpectedly.',
  remedy: 'Try again. If it keeps failing, reload the page.',
};

export interface FoundModel {
  artifactId: string;
  name: string;
  workspaceName: string | null;
}

export interface UseFlowOptions {
  /** The outside world, or a function that makes it on first use. */
  services: FlowServices | (() => FlowServices);
  /** The plan as rendered, for what the flow shows. */
  scenario: Scenario;
  /** The plan as it is right now, for what the flow writes. */
  getScenario: () => Scenario;
  applyScenario: (next: Scenario) => void;
  advisor: Pick<AdvisorApi, 'loadSource' | 'evidenceLevel' | 'noteImportedLoad' | 'noteCostEvidence' | 'probe' | 'holdsProbeCosts'>;
  /** Hours added to UTC to get the admin's local hour. Defaults to the browser's. */
  utcOffsetHours?: () => number;
}

export interface FlowApi {
  /** Where the models, the load and the costs are read from. FUAM until the admin chooses the Capacity Metrics app. */
  source: BaselineSourceId;
  /** Whether test queries are offered: with the Capacity Metrics app, or with any source when the app is connected to the accelerator. */
  testQueries: boolean;
  /** The app is connected to a Capacity Events accelerator, whose capacity events give the cost of each query seconds after it ran. */
  eventsConnected: boolean;
  /** Reads everything again from another source. The chosen models stay. */
  setSource(source: BaselineSourceId): void;
  catalog: CatalogState;
  retryCatalog(): void;
  selected: ModelChoice[];
  select(model: ModelChoice): void;
  deselect(modelId: string): void;
  /** Another model fits in the plan, which holds a limited number of workloads. */
  canSelectMore: boolean;
  findModel(query: string): Promise<FindModelsResult>;
  addFound(found: FoundModel): Promise<void>;
  /** The capacity the chosen models run on, when the metrics model lists it. */
  capacity: CapacityInfo | null;
  /** A chosen model's capacity is unknown: the admin has to say which one it is. */
  needsCapacity: boolean;
  setCapacity(capacityId: string): void;
  /** The size the load is read relative to. Null when neither Fabric nor the metrics model gave one the planner models. */
  sku: { name: string; source: 'picked' | 'fabric' | 'metrics' } | null;
  setSku(name: string): void;
  load: LoadState;
  rereadLoad(): void;
  /** The import dialog set the load: it stands in for the flow's own reading until that is read again. */
  imported: ImportedLoad | null;
  noteImported(info: ImportedLoad): void;
  mode: BaselineMode;
  setMode(mode: BaselineMode): void;
  /** Which days of the history the existing load is made from. The working days until the admin says otherwise. */
  dayChoice: DayChoice;
  setDayChoice(choice: DayChoice): void;
  /** The days of the reading, oldest first: the whole ones can be chosen. Empty until it is read, or when it came without its hours. */
  readDays: ReadDay[];
  /** The hourly average and busy day of the days chosen, when the reading is ready. */
  profile: LoadProfile | null;
  patterns: CapacityPatterns | null;
  history: HistoryState;
  retryHistory(): void;
  /** What the history measured, by chosen model, over the days the cost is read from (see `costDays`). */
  calibrations: Record<string, Calibration>;
  /** What it measured over the days picked in step 2, by chosen model, whichever days the cost is read from. Empty when `costDays.available` is false. */
  calibrationsPicked: Record<string, Calibration>;
  /** What it measured over every day of the history, by chosen model. */
  calibrationsAll: Record<string, Calibration>;
  /** Which days the cost of a query is read from, and whether the days picked in step 2 can be them. */
  costDays: CostDays;
  setCostDays(choice: CostDays['choice']): void;
  /** What Power BI says about the row-level security of each chosen model, by model id. Absent until it is asked. */
  security: Record<string, SecurityState>;
  cost: CostChoice;
  /** Where the DAX cost of each chosen model comes from, by model id. */
  daxSources: Record<string, DaxSource>;
  /** The measured questions of a pilot the plan rests on, when it does: they stand in for the history. */
  pilot: { questions: number; withAgent: boolean } | null;
  /**
   * Gives a chosen model's cost back what its history measured, for one model or all, by the basis chosen (the
   * model's last one, or the average) and accepting a sample too thin to rely on when asked to. Does nothing for a
   * model with no queries to learn from.
   */
  chooseHistory(options?: { acceptThin?: boolean; modelId?: string; basis?: CostBasis }): void;
  /**
   * The admin sets a chosen model's average cost of a query, how many queries a question runs, or the extra cost
   * of row-level security (a number says roles apply and what they add; null says they do not).
   */
  editCost(modelId: string, change: { mean?: number; queriesPerQuestion?: number; rlsExtraPct?: number | null }): void;
  readiness: Readiness;
  confidence: Confidence;
  /** What the admin said they entered by hand. */
  acks: FlowAcks;
  enterAllByHand(): void;
  /** A plan was loaded from a file: the flow starts over, and the plan counts as the admin's own unless it is the starter. */
  loadedFromFile(isStarter: boolean): void;
  reset(): void;
}

const valuesOf = (profile: ParametricProfile): CostValues => ({
  daxCuMedian: profile.daxCuMedian,
  daxCuP95: profile.daxCuP95,
});

/** What a model's cost holds before anything measured or typed it: nothing. */
const unmeasuredValues = (): CostValues => valuesOf(unmeasuredProfile());

const capacityOfModels = (models: ModelChoice[]): string | null => models.find((m) => m.capacityId !== '')?.capacityId ?? null;

/** The model's cost profile, when its workload is on it (a pilot's measured questions can take its place). */
function ownProfile(scenario: Scenario, model: ModelChoice): ParametricProfile | null {
  const profile = scenario.profiles.find((p) => p.id === modelProfileId(model.id));
  const workload = scenario.workloads.find((w) => w.id === modelWorkloadId(model.id));
  return profile?.kind === 'parametric' && workload?.profileId === profile.id ? profile : null;
}

/** The profile with no extra cost for row-level security. */
function withoutRls(profile: ParametricProfile): ParametricProfile {
  const copy = { ...profile };
  delete copy.rlsExtraPct;
  return copy;
}

/** The model's DAX cost back to nothing, for a cost the flow took from a history that no longer stands. */
function withUnmeasuredDax(scenario: Scenario, model: ModelChoice): Scenario {
  const empty = unmeasuredProfile();
  const id = modelProfileId(model.id);
  return {
    ...scenario,
    profiles: scenario.profiles.map((p) => (p.id === id && p.kind === 'parametric' ? { ...p, daxCuMedian: empty.daxCuMedian, daxCuP95: empty.daxCuP95 } : p)),
  };
}

export function useFlow(options: UseFlowOptions): FlowApi {
  const { scenario, advisor } = options;
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  const servicesRef = useRef<FlowServices | null>(null);
  const services = useCallback((): FlowServices => {
    if (!servicesRef.current) {
      const { services: given } = optionsRef.current;
      servicesRef.current = typeof given === 'function' ? given() : given;
    }
    return servicesRef.current;
  }, []);
  const offsetHours = useCallback(() => (optionsRef.current.utcOffsetHours ?? browserOffsetHours)(), []);

  /* --- the source ------------------------------------------------------------------------------- */

  const [source, setSourceState] = useState<BaselineSourceId>(DEFAULT_SOURCE);
  const sourceRef = useRef<BaselineSourceId>(DEFAULT_SOURCE);

  // Test queries can be read back from the Capacity Metrics app, or from the capacity events of the accelerator when
  // the app is connected to it (with FUAM too): FUAM alone keeps daily totals, from which a few queries cannot be read.
  const eventsConnection = useEventsConnection();
  const eventsConnected = eventsConnection !== 'checking' && eventsConnection.kind === 'connected';
  const testQueries = source !== 'fuam' || eventsConnected;

  /* --- the catalog: models and capacities the admin can see ------------------------------------ */

  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [catalog, setCatalog] = useState<CatalogState>({ status: 'loading' });
  const catalogRef = useRef<Catalog | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const settle = (state: CatalogState) => {
      if (controller.signal.aborted) return;
      catalogRef.current = state.status === 'ready' ? state.catalog : null;
      setCatalog(state);
    };
    services()
      .loadCatalog(controller.signal, source)
      .then(
        (result) => settle(result.ok ? { status: 'ready', catalog: restrictToAllowed(result.catalog) } : { status: 'failed', failure: result }),
        () => settle({ status: 'failed', failure: UNEXPECTED })
      );
    return () => controller.abort();
  }, [services, catalogAttempt, source]);
  const retryCatalog = useCallback(() => {
    setCatalog({ status: 'loading' });
    setCatalogAttempt((n) => n + 1);
  }, []);

  /* --- what the flow wrote into the plan ------------------------------------------------------- */

  const [acks, setAcks] = useState<FlowAcks>(NO_ACKS);

  const [cost, setCostState] = useState<CostChoice>(NO_COST);
  const costRef = useRef<CostChoice>(NO_COST);
  const setCost = useCallback((next: CostChoice) => {
    costRef.current = next;
    setCostState(next);
  }, []);

  /** What the flow last wrote into each chosen model's cost, by model id. */
  const [appliedMap, setAppliedMap] = useState<Record<string, CostValues>>({});
  const appliedRef = useRef<Record<string, CostValues>>({});
  const setApplied = useCallback((next: Record<string, CostValues>) => {
    appliedRef.current = next;
    setAppliedMap(next);
  }, []);
  /** Which of the history's figures the flow last wrote into each chosen model's cost, by model id. */
  const [basesMap, setBasesMap] = useState<Record<string, CostBasis>>({});
  const basesRef = useRef<Record<string, CostBasis>>({});
  const setBases = useCallback((next: Record<string, CostBasis>) => {
    basesRef.current = next;
    setBasesMap(next);
  }, []);
  /** The cost signature when the flow told the advisor its evidence, so evidence the advisor wrote can be told apart. */
  const [flowMark, setFlowMark] = useState<string | null>(null);

  /** A load the import dialog set; it stands in for the flow's own reading until that is read again. */
  const [imported, setImportedState] = useState<ImportedLoad | null>(null);
  const importedRef = useRef<ImportedLoad | null>(null);
  const setImported = useCallback((next: ImportedLoad | null) => {
    importedRef.current = next;
    setImportedState(next);
  }, []);

  const [pickedSku, setPickedSku] = useState<string | null>(null);

  /** The plan with the load of an existing capacity taken out, for when the capacity it was read for is no longer the one chosen. */
  const dropLoad = useCallback(
    (scenarioNow: Scenario): Scenario => ({
      ...scenarioNow,
      baseline: { ...defaultBaseline(), growthPct: scenarioNow.baseline.growthPct },
    }),
    []
  );

  /* --- the chosen models ------------------------------------------------------------------------ */

  const [selected, setSelected] = useState<ModelChoice[]>([]);
  const selectedRef = useRef<ModelChoice[]>([]);
  /** The models the flow made workloads for. A model workload that came with a plan loaded from a file is not among them. */
  const ownedRef = useRef<Set<string>>(new Set());
  /** Counts the times the flow started over, so a lookup that finishes afterwards can tell it is too late. */
  const epochRef = useRef(0);
  /** The models whose row-level security the admin has ruled on, which a reading of Power BI must not undo. */
  const rlsTouchedRef = useRef<Set<string>>(new Set());

  /** Writes the chosen models into the plan. Returns false, changing nothing, when they would not fit in it. */
  const commitSelection = useCallback(
    (next: ModelChoice[]): boolean => {
      const { getScenario, applyScenario } = optionsRef.current;
      const previous = selectedRef.current;
      const owned = new Set([...ownedRef.current, ...next.map((m) => m.id.toLowerCase())]);
      let plan = withModelWorkloads(getScenario(), next, unmeasuredProfile(), owned);
      if (plan.workloads.length > LIMITS.maxWorkloads) return false;

      // Another capacity, or none: the load the plan holds was read for the capacity before, not this one.
      const before = capacityOfModels(previous);
      if (before !== null && before !== capacityOfModels(next)) {
        plan = dropLoad(plan);
        setPickedSku(null);
        setImported(null);
      }
      ownedRef.current = new Set(next.map((m) => m.id.toLowerCase()));
      selectedRef.current = next;
      setSelected(next);
      applyScenario(plan);
      return true;
    },
    [dropLoad, setImported]
  );

  const select = useCallback(
    (model: ModelChoice) => {
      const current = selectedRef.current;
      if (current.some((m) => m.id === model.id)) return;
      // One capacity at a time: the forecast is for the capacity the models share.
      const established = capacityOfModels(current);
      if (established !== null && model.capacityId !== '' && model.capacityId !== established) return;
      if (!commitSelection([...current, model])) return;
      // Choosing a model means reading the numbers from Fabric, so numbers entered by hand no longer stand in for them.
      if (current.length === 0) setAcks(NO_ACKS);
    },
    [commitSelection]
  );

  const deselect = useCallback(
    (modelId: string) => {
      const next = selectedRef.current.filter((m) => m.id !== modelId);
      if (next.length === 0) {
        setCost(NO_COST);
        setFlowMark(null);
      }
      setApplied(Object.fromEntries(Object.entries(appliedRef.current).filter(([id]) => id !== modelId)));
      setBases(Object.fromEntries(Object.entries(basesRef.current).filter(([id]) => id !== modelId)));
      commitSelection(next);
    },
    [commitSelection, setApplied, setBases, setCost]
  );

  const findModel = useCallback((query: string) => services().findModel(query), [services]);

  const addFound = useCallback(
    async (found: FoundModel) => {
      const id = found.artifactId.toLowerCase();
      // The lookup only offers models the app may read; a model it may not is not added, whatever the lookup said.
      const allowance = catalogRef.current?.allowance;
      if (allowance && !isAllowed(allowance, id)) return;
      const listed = catalogRef.current?.models.find((m) => m.id === id);
      if (listed) {
        select(listed);
        return;
      }
      const epoch = epochRef.current;
      const capacityId = (await services().capacityOfModel(id, sourceRef.current)) ?? '';
      // The admin started over while the capacity was being looked up: the model is no longer wanted.
      if (epoch !== epochRef.current) return;
      select({ id, name: found.name, workspaceId: '', workspaceName: found.workspaceName ?? 'Unknown workspace', capacityId });
    },
    [select, services]
  );

  const setCapacity = useCallback((capacityId: string) => {
    const id = capacityId.toLowerCase();
    const current = selectedRef.current;
    const established = capacityOfModels(current);
    if (established !== null && established !== id) return;
    const next = current.map((m) => (m.capacityId === '' ? { ...m, capacityId: id } : m));
    selectedRef.current = next;
    setSelected(next);
  }, []);

  /* --- the capacity of the chosen models ---------------------------------------------------------- */

  const capacityId = capacityOfModels(selected);
  const needsCapacity = selected.some((m) => m.capacityId === '');
  const catalogData = catalog.status === 'ready' ? catalog.catalog : null;
  const capacity = useMemo(
    () => (capacityId && catalogData ? (catalogData.capacities.find((c) => c.id === capacityId) ?? null) : null),
    [capacityId, catalogData]
  );

  const sku = useMemo<FlowApi['sku']>(() => {
    if (pickedSku !== null) return { name: pickedSku, source: 'picked' };
    const modelled = capacity ? toFabricSku(capacity.sku) : null;
    if (!capacity || !modelled) return null;
    return { name: modelled.name, source: capacity.skuSource === 'fabric' ? 'fabric' : 'metrics' };
  }, [pickedSku, capacity]);

  /* --- the load of the capacity ----------------------------------------------------------------- */

  const [mode, setModeState] = useState<BaselineMode>('busy');
  const modeRef = useRef<BaselineMode>('busy');
  const [dayChoice, setDayChoice] = useState<DayChoice>(DEFAULT_DAY_CHOICE);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadResult, setLoadResult] = useState<{ key: string; result: BaselineFetchResult } | null>(null);
  const [loadProgress, setLoadProgress] = useState<{ key: string; done: number; total: number } | null>(null);

  const capacityName = capacity?.name ?? null;
  const skuName = sku?.name ?? null;
  const skuNameRef = useRef<string | null>(null);
  useEffect(() => {
    skuNameRef.current = skuName;
  });
  const loadKey = capacityId !== null && capacityName !== null && skuName !== null ? `${capacityId}|${skuName}|${source}|${loadAttempt}` : null;

  // The percentages of a reading are relative to a size, so a reading taken for another size no longer holds.
  const setSku = useCallback(
    (name: string) => {
      setPickedSku(name);
      if (name === skuNameRef.current) return;
      const { getScenario, applyScenario } = optionsRef.current;
      applyScenario(dropLoad(getScenario()));
      setImported(null);
    },
    [dropLoad, setImported]
  );

  useEffect(() => {
    if (loadKey === null || capacityId === null || capacityName === null || skuName === null) return undefined;
    const controller = new AbortController();
    services()
      .readLoad({
        source,
        capacityId,
        capacityName,
        sku: skuName,
        days: LOAD_DAYS,
        utcOffsetHours: offsetHours(),
        signal: controller.signal,
        onProgress: (done, total) => {
          if (!controller.signal.aborted) setLoadProgress({ key: loadKey, done, total });
        },
      })
      .then(
        (result) => {
          if (!controller.signal.aborted) setLoadResult({ key: loadKey, result });
        },
        () => {
          if (!controller.signal.aborted) setLoadResult({ key: loadKey, result: UNEXPECTED });
        }
      );
    return () => controller.abort();
  }, [loadKey, capacityId, capacityName, skuName, source, services, offsetHours]);

  const load = useMemo<LoadState>(() => {
    if (loadKey === null) return { status: 'idle' };
    if (loadResult?.key === loadKey) {
      return loadResult.result.ok
        ? { status: 'ready', baseline: loadResult.result.baseline }
        : { status: 'failed', failure: loadResult.result };
    }
    const progress = loadProgress?.key === loadKey ? loadProgress : null;
    return { status: 'reading', done: progress?.done ?? 0, total: progress?.total ?? LOAD_DAYS };
  }, [loadKey, loadResult, loadProgress]);

  // The plan takes the reading, and again when the admin switches between the busy day and the typical day, or
  // between the days of the history. A load the import dialog set is not written over: reading again is how the
  // admin goes back to this reading.
  useEffect(() => {
    if (load.status !== 'ready' || importedRef.current !== null) return;
    const { getScenario, applyScenario, advisor: adv } = optionsRef.current;
    const current = getScenario();
    // Growth is a planning assumption, not something the history says.
    const baseline = { ...toPlannerBaseline(load.baseline, mode, dayChoice), growthPct: current.baseline.growthPct };
    applyScenario({ ...current, baseline });
    adv.noteImportedLoad(baseline, { source: load.baseline.source, stale: load.baseline.quality.stale });
  }, [load, mode, dayChoice]);

  const setMode = useCallback((next: BaselineMode) => {
    modeRef.current = next;
    setModeState(next);
  }, []);
  const days = useMemo(() => (load.status === 'ready' ? readDays(load.baseline) : []), [load]);
  const profile = useMemo(() => (load.status === 'ready' ? loadProfile(load.baseline, dayChoice) : null), [load, dayChoice]);
  const rereadLoad = useCallback(() => {
    setImported(null);
    setLoadAttempt((n) => n + 1);
  }, [setImported]);

  /* --- what the capacity already spends on questions ------------------------------------------------ */

  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [historyResult, setHistoryResult] = useState<{ key: string; result: HistoryOutcome } | null>(null);
  const modelIdsKey = useMemo(
    () => selected.filter((m) => m.capacityId !== '').map((m) => m.id).sort().join(','),
    [selected]
  );
  const historyKey = capacityId !== null && modelIdsKey !== '' ? `${capacityId}|${modelIdsKey}|${source}|${historyAttempt}` : null;

  useEffect(() => {
    if (historyKey === null || capacityId === null) return undefined;
    const controller = new AbortController();
    services()
      .readHistory({ source, capacityId, modelIds: modelIdsKey.split(','), signal: controller.signal })
      .then(
        (result) => {
          if (!controller.signal.aborted) setHistoryResult({ key: historyKey, result });
        },
        () => {
          if (!controller.signal.aborted) setHistoryResult({ key: historyKey, result: UNEXPECTED });
        }
      );
    return () => controller.abort();
  }, [historyKey, capacityId, modelIdsKey, source, services]);

  const history = useMemo<HistoryState>(() => {
    if (historyKey === null) return { status: 'idle' };
    if (historyResult?.key !== historyKey) return { status: 'reading' };
    return historyResult.result.ok
      ? { status: 'ready', history: historyResult.result.history }
      : { status: 'failed', failure: historyResult.result };
  }, [historyKey, historyResult]);
  const retryHistory = useCallback(() => setHistoryAttempt((n) => n + 1), []);

  /*
   * The days the cost of a query is read from. By default the days picked in step 2, so the load and the cost of a query
   * describe the same days; the admin can read every day instead, which gives a steadier average when the days picked
   * hold few queries. Only FUAM can follow the pick (it keeps its rows by day, which `scopeHistory` cuts), and only while
   * the flow's own reading is the load: one set in the import dialog has no days to pick.
   */
  const [costDaysChoice, setCostDaysChoice] = useState<CostDays['choice']>('picked');
  const pickable = source === 'fuam' && imported === null && load.status === 'ready' && profile?.selectable === true && (history.status !== 'ready' || history.history.rows !== undefined);
  const pickedScope = useMemo<HistoryScope | null>(
    () => (pickable && profile && load.status === 'ready' ? { label: profile.label, dates: profile.dates, offsetHours: load.baseline.utcOffsetHours } : null),
    [pickable, profile, load]
  );
  // The history made again for the days picked, whichever days the cost is read from: the choice shows both.
  const pickedHistory = useMemo(() => (history.status === 'ready' ? scopeHistory(history.history, pickedScope) : null), [history, pickedScope]);
  const scopedHistory = costDaysChoice === 'picked' ? pickedHistory : history.status === 'ready' ? history.history : null;
  const costDays: CostDays = {
    choice: costDaysChoice,
    available: pickable,
    label: pickable && profile ? profile.label : '',
    dates: pickable && profile ? profile.dates : [],
    days: pickable && profile ? profile.dates.length : 0,
    offsetHours: pickable && load.status === 'ready' ? load.baseline.utcOffsetHours : 0,
  };

  const historyRef = useRef<CostHistory | null>(null);

  /**
   * The DAX cost of each chosen model with what the history measured, by a basis: the average of its queries
   * unless the admin chose another figure. A reading that arrives by itself only writes where nobody changed the
   * cost since the flow set it (or where it is still empty), and keeps the basis the flow wrote last; `force` is
   * the admin choosing the history, which also gives back a cost a pilot had taken over or test queries had
   * set. `only` limits it to one model; `basis` says which figure to write.
   */
  const applyHistory = useCallback(
    (data: CostHistory, acceptThin: boolean, force: boolean, only?: string, basis?: CostBasis) => {
      const { getScenario, applyScenario, advisor: adv } = optionsRef.current;
      const models = selectedRef.current.filter((m) => only === undefined || m.id === only);
      if (models.length === 0) return;

      let next = getScenario();
      const written: Record<string, CostValues> = {};
      const writtenBases: Record<string, CostBasis> = {};
      const dropped: string[] = [];
      for (const model of models) {
        const calibration = calibrationFor(data, model.id);
        if (!daxUsable(calibration.dax, acceptThin)) {
          // A cost the flow took from the history, which these days no longer give (other days were picked, and they hold
          // too few queries or none): it goes back to nothing, as when the source changes.
          const profile = ownProfile(next, model);
          const before = appliedRef.current[model.id];
          if (!force && profile && before !== undefined && sameDax(valuesOf(profile), before)) {
            next = withUnmeasuredDax(next, model);
            dropped.push(model.id);
          }
          continue;
        }
        if (force) next = withModelProfile(next, model, unmeasuredProfile());
        const profile = ownProfile(next, model);
        if (!profile) continue;
        if (!force && !sameDax(valuesOf(profile), appliedRef.current[model.id] ?? unmeasuredValues())) continue;
        const wanted = basis ?? basesRef.current[model.id] ?? 'average';
        // A figure the history cannot give any more (it was read again) is the average, which is what gets written.
        const chosen = costFor(calibration.dax, wanted) === null ? 'average' : wanted;
        // The history starts with no extra cost for row-level security (see the effect below): one the flow added for
        // another kind of cost goes, and one the admin chose stays.
        const fromHistory = profileFromHistory(profile, calibration, { name: model.name, acceptThin, basis: chosen });
        const updated = rlsTouchedRef.current.has(model.id) ? fromHistory : withoutRls(fromHistory);
        next = { ...next, profiles: next.profiles.map((p) => (p.id === updated.id ? updated : p)) };
        written[model.id] = valuesOf(updated);
        writtenBases[model.id] = chosen;
      }
      if (Object.keys(written).length === 0 && dropped.length === 0) return;

      applyScenario(next);
      if (Object.keys(written).length > 0) {
        adv.noteCostEvidence('L2', next);
        setFlowMark(costSignature(next));
        setCost({ acceptThin });
      }
      const kept = <T,>(held: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(held).filter(([id]) => !dropped.includes(id)));
      setApplied({ ...kept(appliedRef.current), ...written });
      setBases({ ...kept(basesRef.current), ...writtenBases });
    },
    [setApplied, setBases, setCost]
  );

  // A reading that arrives sets the cost of every model that has enough queries in it, over the days the cost is read from:
  // it is made again when other days are picked, or when the admin reads every day instead.
  useEffect(() => {
    if (scopedHistory === null) return;
    historyRef.current = scopedHistory;
    if (selectedRef.current.length === 0) return;
    applyHistory(scopedHistory, costRef.current.acceptThin, false);
  }, [scopedHistory, applyHistory]);

  const chooseHistory = useCallback(
    (opts?: { acceptThin?: boolean; modelId?: string; basis?: CostBasis }) => {
      if (historyRef.current) applyHistory(historyRef.current, opts?.acceptThin ?? costRef.current.acceptThin, true, opts?.modelId, opts?.basis);
    },
    [applyHistory]
  );

  const editCost = useCallback((modelId: string, change: { mean?: number; queriesPerQuestion?: number; rlsExtraPct?: number | null }) => {
    const { getScenario, applyScenario } = optionsRef.current;
    const model = selectedRef.current.find((m) => m.id === modelId);
    if (!model) return;
    const current = getScenario();
    const profile = ownProfile(current, model);
    if (!profile) return;
    const updated: ParametricProfile = {
      ...profile,
      ...(change.mean !== undefined ? daxFromMean(change.mean) : {}),
      ...(change.queriesPerQuestion !== undefined ? { queriesPerQuestion: change.queriesPerQuestion } : {}),
    };
    if (change.rlsExtraPct !== undefined) {
      // The admin has said what they think of the model's security: a reading of Power BI does not decide it any more.
      rlsTouchedRef.current.add(modelId);
      if (change.rlsExtraPct === null) delete updated.rlsExtraPct;
      else updated.rlsExtraPct = Math.min(Math.max(change.rlsExtraPct, 0), MAX_RLS_EXTRA_PCT);
    }
    applyScenario({ ...current, profiles: current.profiles.map((p) => (p.id === updated.id ? updated : p)) });
  }, []);

  /* --- whether Power BI says the chosen models define row-level security ---------------------- */

  const [security, setSecurity] = useState<Record<string, SecurityState>>({});
  const securityRef = useRef<Record<string, SecurityState>>({});
  const setSecurityOf = useCallback((modelId: string, state: SecurityState) => {
    securityRef.current = { ...securityRef.current, [modelId]: state };
    setSecurity(securityRef.current);
  }, []);

  useEffect(() => {
    for (const model of selected) {
      if (securityRef.current[model.id] !== undefined) continue;
      setSecurityOf(model.id, { status: 'reading' });
      services()
        .readSecurity({ modelId: model.id, workspaceId: model.workspaceId })
        .catch(() => ({ rls: null, reason: 'Power BI did not answer.', aborted: false }))
        .then((reading) => {
          if (reading.rls === null) setSecurityOf(model.id, { status: 'unknown', reason: reading.reason ?? 'Power BI did not say.' });
          else setSecurityOf(model.id, { status: 'known', rls: reading.rls });
        });
    }
  }, [selected, services, setSecurityOf]);

  // A chosen model must have its workload: one removed from the plan comes back, with no users yet.
  useEffect(() => {
    const models = selectedRef.current;
    if (models.length === 0) return;
    if (models.every((m) => scenario.workloads.some((w) => w.id === modelWorkloadId(m.id)))) return;
    const { getScenario, applyScenario } = optionsRef.current;
    applyScenario(withModelWorkloads(getScenario(), models, unmeasuredProfile(), ownedRef.current));
  }, [scenario.workloads, selected]);

  /* --- by hand, and starting over -------------------------------------------------------------- */

  const enterAllByHand = useCallback(() => setAcks(ALL_ACKS), []);

  const startOver = useCallback(() => {
    epochRef.current += 1;
    ownedRef.current = new Set();
    rlsTouchedRef.current = new Set();
    selectedRef.current = [];
    historyRef.current = null;
    modeRef.current = 'busy';
    setSelected([]);
    setCost(NO_COST);
    setApplied({});
    setBases({});
    setFlowMark(null);
    setImported(null);
    setPickedSku(null);
    setModeState('busy');
    setDayChoice(DEFAULT_DAY_CHOICE);
    setCostDaysChoice('picked');
    setLoadResult(null);
    setLoadProgress(null);
    setHistoryResult(null);
  }, [setApplied, setBases, setCost, setImported]);
  const reset = useCallback(() => {
    startOver();
    setAcks(NO_ACKS);
  }, [startOver]);

  const setSource = useCallback(
    (next: BaselineSourceId) => {
      if (next === sourceRef.current) return;
      sourceRef.current = next;
      setSourceState(next);
      setCatalog({ status: 'loading' });
      setImported(null);
      // What the plan holds was read from the other source: the load goes, and so does a cost the flow took from its
      // history (the new source gives them again when it can). A number the admin typed or the advisor measured stays.
      const { getScenario, applyScenario } = optionsRef.current;
      let plan = dropLoad(getScenario());
      for (const model of selectedRef.current) {
        const profile = ownProfile(plan, model);
        const written = appliedRef.current[model.id];
        if (profile && written !== undefined && sameDax(valuesOf(profile), written)) plan = withUnmeasuredDax(plan, model);
      }
      applyScenario(plan);
      setApplied({});
      setBases({});
    },
    [dropLoad, setApplied, setBases, setImported]
  );
  const loadedFromFile = useCallback(
    (isStarter: boolean) => {
      startOver();
      // A plan from a file is the admin's own, but its usage is read off the plan: a saved plan with no users yet is not ready.
      setAcks(isStarter ? NO_ACKS : { capacity: true, cost: true, usage: false });
    },
    [startOver]
  );

  /* --- what the screen shows ------------------------------------------------------------------- */

  const calibrations = useMemo<Record<string, Calibration>>(
    () => (scopedHistory ? Object.fromEntries(selected.map((model) => [model.id, calibrationFor(scopedHistory, model.id)])) : {}),
    [scopedHistory, selected]
  );
  const calibrationsPicked = useMemo<Record<string, Calibration>>(
    () => (pickedHistory && pickedScope ? Object.fromEntries(selected.map((model) => [model.id, calibrationFor(pickedHistory, model.id)])) : {}),
    [pickedHistory, pickedScope, selected]
  );
  const calibrationsAll = useMemo<Record<string, Calibration>>(
    () => (history.status === 'ready' ? Object.fromEntries(selected.map((model) => [model.id, calibrationFor(history.history, model.id)])) : {}),
    [history, selected]
  );

  // Every chosen model's cost is measured or typed, and so is the data agent's own cost when the plan counts it: the plan holds
  // a cost only when something gave it one, so whether it is there is read from the plan itself.
  const ready = useMemo(
    () =>
      readiness({
        scenario,
        models: selected.map((m) => m.id),
        unresolved: needsCapacity,
        load: advisor.loadSource,
        acks,
      }),
    [scenario, selected, needsCapacity, advisor.loadSource, acks]
  );

  const patterns = useMemo(
    () =>
      load.status === 'ready'
        ? capacityPatterns({
            baseline: scenario.baseline,
            cus: getSku(scenario.baseline.currentSku).cus,
            policy: scenario.policy,
            usage: scenario.usage,
          })
        : null,
    [load.status, scenario.baseline, scenario.policy, scenario.usage]
  );

  // What the test queries that measured a model's cost were like, while the plan still holds their average.
  const probedCosts = advisor.probe?.costs ?? null;
  const probeQualityOf = (modelId: string): ProbeQuality | null =>
    probedCosts !== null && probedCosts.modelArtifactId.toLowerCase() === modelId.toLowerCase() && advisor.holdsProbeCosts(probedCosts) ? probeQuality(probedCosts) : null;

  const modelCosts: ModelCost[] = selected.map((model) => {
    const profile = ownProfile(scenario, model);
    const state = security[model.id];
    const setByMeasurement = measuredDaxOf(profile ?? undefined) !== null ? measuredAgentOf(profile ?? undefined) : null;
    return {
      calibration: calibrations[model.id] ?? null,
      applied: appliedMap[model.id] !== undefined,
      basis: basesMap[model.id] ?? 'average',
      rlsExtraPct: profile?.rlsExtraPct,
      roles: state?.status === 'known' && state.rls,
      reference: appliedMap[model.id] ?? unmeasuredValues(),
      current: profile ? valuesOf(profile) : null,
      probe: probeQualityOf(model.id),
      measurement: setByMeasurement ? { questions: setByMeasurement.questions } : null,
    };
  });
  const pilotProfile = scenario.profiles.find((p) => p.kind === 'empirical' && scenario.workloads.some((w) => w.profileId === p.id));
  const pilot =
    pilotProfile?.kind === 'empirical'
      ? { questions: pilotProfile.samples.length, withAgent: pilotProfile.samples.some((s) => s.aiCuSeconds > 0) }
      : null;

  // The advisor wrote the evidence when the plan's cost is no longer the one the flow told it about.
  const advisorMark = advisor.evidenceLevel === 'L2' && costSignature(scenario) !== flowMark;
  const daxSources = Object.fromEntries(selected.map((model, index) => [model.id, daxSourceOf(modelCosts[index], { acceptThin: cost.acceptThin, advisorMark })]));
  // With no model chosen (the numbers are entered by hand) what a query costs is typed, or it is missing.
  const handCostTyped =
    selected.length === 0 &&
    scenario.workloads.length > 0 &&
    scenario.workloads.every((w) => !w.daxOnThisCapacity || daxCostKnown(scenario.profiles.find((p) => p.id === w.profileId)));

  /*
   * Row-level security follows where the cost came from. A cost read from the history starts with no extra: the
   * queries of report viewers had their roles applied, so their cost has them in it, and the step offers no box for
   * it (it says so in a line, and the confidence says when the model defines roles: the Capacity Metrics app records
   * who ran a query but not under which role, and owners and editors bypass roles). Any other cost starts with
   * one: test queries run as the app owner, who bypasses roles, and a typed number says nothing about
   * them. Roles Power BI reports are then planned for, until the admin says otherwise. An extra the flow added for
   * one kind of cost is taken away when the history takes the cost over; one the admin chose stays, and is shown.
   */
  const daxKindsRef = useRef<Record<string, DaxSource['kind']>>({});
  useEffect(() => {
    daxKindsRef.current = Object.fromEntries(Object.entries(daxSources).map(([id, source]) => [id, source.kind]));
  });
  const rlsKey = selected
    .map((model) => {
      const state = security[model.id];
      return `${model.id}:${daxSources[model.id]?.kind}:${state?.status === 'known' ? state.rls : '-'}`;
    })
    .join(' ');
  useEffect(() => {
    // Whether the cost comes from the history is not known while it is being read.
    if (history.status === 'reading') return;
    const { getScenario, applyScenario } = optionsRef.current;
    const current = getScenario();
    const replaced = new Map<string, ParametricProfile>();
    for (const model of selectedRef.current) {
      const profile = ownProfile(current, model);
      if (!profile) continue;
      if (daxKindsRef.current[model.id] === 'history') {
        if (profile.rlsExtraPct !== undefined && !rlsTouchedRef.current.has(model.id)) replaced.set(profile.id, withoutRls(profile));
        continue;
      }
      const state = securityRef.current[model.id];
      if (profile.rlsExtraPct !== undefined || rlsTouchedRef.current.has(model.id) || state?.status !== 'known' || !state.rls) continue;
      replaced.set(profile.id, { ...profile, rlsExtraPct: DEFAULT_RLS_EXTRA_PCT });
    }
    if (replaced.size === 0) return;
    applyScenario({ ...current, profiles: current.profiles.map((p) => replaced.get(p.id) ?? p) });
  }, [rlsKey, history.status]);

  const agentInPlan = agentCostOf(scenario);
  const confidence = confidenceOf({
    ...evidenceFor({
      baselinePreset: scenario.baseline.preset,
      load: advisor.loadSource,
      loadBaseline: load.status === 'ready' ? load.baseline : null,
      imported,
      loadDays: profile?.selectable && profile.days > 0 ? { used: profile.days, label: profile.label } : null,
      baselineSpikes: scenario.baseline.spikes ?? null,
      evidence: advisor.evidenceLevel,
      advisorMark,
      acceptThin: cost.acceptThin,
      models: modelCosts,
      agent: {
        counted: agentInPlan.counted,
        cuSeconds: agentInPlan.cuSeconds,
        calibration: (selected[0] ? calibrations[selected[0].id]?.agent : undefined) ?? null,
        basis: agentBasisInPlan(scenario),
      },
      handCostTyped,
      pilot,
    }),
    source,
    testQueries,
  });

  return {
    source,
    testQueries,
    eventsConnected,
    setSource,
    catalog,
    retryCatalog,
    selected,
    select,
    deselect,
    canSelectMore: selected.length === 0 || scenario.workloads.length < LIMITS.maxWorkloads,
    findModel,
    addFound,
    capacity,
    needsCapacity,
    setCapacity,
    sku,
    setSku,
    load,
    rereadLoad,
    imported,
    noteImported: setImported,
    mode,
    setMode,
    dayChoice,
    setDayChoice,
    readDays: days,
    profile,
    patterns,
    history,
    retryHistory,
    calibrations,
    calibrationsPicked,
    calibrationsAll,
    costDays,
    setCostDays: setCostDaysChoice,
    security,
    cost,
    daxSources,
    pilot,
    chooseHistory,
    editCost,
    readiness: ready,
    confidence,
    acks,
    enterAllByHand,
    loadedFromFile,
    reset,
  };
}
