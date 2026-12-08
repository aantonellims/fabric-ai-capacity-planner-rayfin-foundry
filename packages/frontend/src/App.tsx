import { Copy, Download, Moon, Sparkles, Sun, Upload } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

import { probeMessage } from '@/components/advisor/suggestions';
import { AdvisorPanel } from '@/components/advisor/AdvisorPanel';
import { useElementHeight } from '@/components/advisor/use-element-height';
import { CalibrateView } from '@/components/CalibrateView';
import { DisclaimerBar } from '@/components/Disclaimer';
import { FlowSteps } from '@/components/flow/FlowSteps';
import type { MeasurementApi } from '@/components/flow/AgentMeasurement';
import { BaselineImport, type BaselineImportInfo } from '@/components/inputs/BaselineImport';
import type { ImportedLoad } from '@/components/inputs/CapacitySection';
import { GrowthSection, PolicySection, UsageSection } from '@/components/inputs/PlanningSections';
import { MethodView } from '@/components/MethodView';
import { ResultsPanel } from '@/components/results/ResultsPanel';
import { ChooseModelCard } from '@/components/results/ChooseModelCard';
import { Button, Collapsible, TabPanel, Tabs } from '@/components/ui';
import { useAdvisor } from '@/hooks/use-advisor';
import { useFlow } from '@/hooks/use-flow';
import { useMediaQuery } from '@/hooks/use-media-query';
import { DataSourceContext } from '@/hooks/source.context';
import { useTheme } from '@/hooks/theme.context';
import { usePlanner } from '@/hooks/use-planner';
import { DEFAULT_DAY_CHOICE, DEFAULT_SOURCE, type BaselineSourceId, type DayChoice } from '@/lib/advisor/baseline';
import type { MeasuredQuestion } from '@/lib/advisor/contracts';
import { DEFAULT_PROBE_SETTINGS, type ProbeSettings } from '@/lib/advisor/probe-settings';
import { questionsMessage, EMPTY_DRAFT, type CalibrateDraft } from '@/lib/advisor/questions';
import { createLiveServices } from '@/lib/advisor/services-live';
import type { AppliedPatch } from '@/lib/advisor/tools';
import { createRayfinTransport } from '@/lib/advisor/transport';
import { withBuildLine } from '@/lib/build';
import type { Confidence } from '@/lib/flow/confidence';
import { STEP_NUMBER, isStarterScenario, loadSummary, previewMessage, type StepKey } from '@/lib/flow/readiness';
import { createLiveFlowServices, type FlowServices } from '@/lib/flow/services';
import { withAgentCost, withHandStarter } from '@/lib/flow/workloads';
import { daxFromMean } from '@/lib/planner/dax-cost';
import { withMeasurementFile, withTypedMeasurement, withoutMeasurement } from '@/lib/planner/agent-cost';
import { measuredDaxOf } from '@/lib/planner/agent-basis';
import { checkScenarioFile, defaultScenario, parseScenario, serializeScenario, type ScenarioParseResult } from '@/lib/planner/scenario';
import { buildSummary } from '@/lib/planner/summary';
import type { Baseline, Policy, Scenario, UsagePattern, Workload } from '@/lib/planner/types';

type TabId = 'plan' | 'calibrate' | 'method';

const TABS: { value: TabId; label: string }[] = [
  { value: 'plan', label: 'Plan' },
  { value: 'calibrate', label: 'Calibrate' },
  { value: 'method', label: 'Method' },
];

interface Notice {
  tone: 'success' | 'danger';
  text: string;
}

function PlannerMark() {
  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden="true"
      className="icon-size-600 shrink-0 text-primary dark:text-brand-foreground"
    >
      <rect x="3" y="17" width="5" height="12" rx="1" fill="currentColor" opacity="0.55" />
      <rect x="10" y="11" width="5" height="18" rx="1" fill="currentColor" opacity="0.75" />
      <rect x="17" y="14" width="5" height="15" rx="1" fill="currentColor" opacity="0.65" />
      <rect x="24" y="6" width="5" height="23" rx="1" fill="currentColor" />
      <path d="M1 9.5h30" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 2" />
    </svg>
  );
}

function download(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function ResetButton({ onReset }: { onReset: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return undefined;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <Button
      size="sm"
      variant={armed ? 'destructive' : 'ghost'}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onReset();
        } else {
          setArmed(true);
        }
      }}
    >
      {armed ? 'Click again to reset' : 'Reset to starter scenario'}
    </Button>
  );
}

function App({ flowServices }: { /** The outside world of the flow. Tests pass a fake; the app makes its own. */ flowServices?: FlowServices } = {}) {
  const [scenario, setScenario] = useState<Scenario>(defaultScenario);
  const [focusSku, setFocusSku] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>('plan');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [advisorOpen, setAdvisorOpen] = useState(false);
  // The widths at which the open advisor slides over the page, and what is left of it is too narrow for the steps and the forecast side by side.
  const forecastFirst = useMediaQuery('(min-width: 1024px) and (max-width: 1719.98px)') && advisorOpen;
  const [importOpen, setImportOpen] = useState(false);
  // What the admin typed on the Calibrate tab: kept here, because the tab is left whenever they look at the plan.
  const [calibrateDraft, setCalibrateDraft] = useState<CalibrateDraft>(EMPTY_DRAFT);
  const [lastImport, setLastImport] = useState<ImportedLoad | null>(null);
  // Whether the forecast on screen is a preview, so the first real one can replace it only once it is computed.
  const [showingPreview, setShowingPreview] = useState(true);
  const planner = usePlanner(scenario, focusSku);
  const { isDark, toggleTheme } = useTheme();
  const importInput = useRef<HTMLInputElement>(null);
  // The advisor drawer starts below the sticky header, so the header buttons stay reachable.
  const header = useRef<HTMLElement>(null);
  const headerHeight = useElementHeight(header);
  // The advisor's tools read the plan as it is right now, not as it was when they started.
  const scenarioRef = useRef(scenario);
  useLayoutEffect(() => {
    scenarioRef.current = scenario;
  }, [scenario]);
  const getScenario = useCallback(() => scenarioRef.current, []);
  // The days of the history the existing load is planned for: the flow owns the choice, the advisor reads it.
  const dayChoiceRef = useRef<DayChoice>(DEFAULT_DAY_CHOICE);
  // Where the load and the costs are read from: the flow owns the choice, the advisor reads it.
  const sourceRef = useRef<BaselineSourceId>(DEFAULT_SOURCE);
  // How many test queries to run and how heavy: step 4 owns the choice, the advisor's plan is built to match it.
  const [probeSettings, setProbeSettings] = useState<ProbeSettings>(DEFAULT_PROBE_SETTINGS);
  const probeSettingsRef = useRef(probeSettings);
  useLayoutEffect(() => {
    probeSettingsRef.current = probeSettings;
  }, [probeSettings]);
  const getProbeSettings = useCallback(() => probeSettingsRef.current, []);
  // The questions the admin gave on the Calibrate tab that the advisor was asked to measure: what its plan has to cover.
  const questionsRef = useRef<MeasuredQuestion[]>([]);
  const getQuestions = useCallback(() => questionsRef.current, []);
  // What the flow rated the evidence at: the advisor's forecast carries the same score. Set once the flow exists.
  const confidenceRef = useRef<Confidence | null>(null);
  const getConfidence = useCallback(() => confidenceRef.current, []);
  const applyAdvisorScenario = useCallback((next: Scenario, applied: AppliedPatch) => {
    scenarioRef.current = next;
    setScenario(next);
    if (applied.skuChanged) setFocusSku(null);
    setNotice({ tone: 'success', text: applied.by === 'admin' ? `Applied: ${applied.title}` : `Advisor change applied: ${applied.title}` });
  }, []);
  const advisor = useAdvisor({
    transport: createRayfinTransport,
    // What the advisor reads of the existing load is for the days the admin chose in step 2, and from the source chosen in step 1, so both show the same figures.
    services: (context) => createLiveServices(context, { dayChoice: () => dayChoiceRef.current, source: () => sourceRef.current }),
    scenario,
    getScenario,
    getProbeSettings,
    getQuestions,
    getConfidence,
    applyScenario: applyAdvisorScenario,
  });
  // The flow writes into the same plan as the advisor, and tells the advisor where the numbers came from.
  const applyFlowScenario = useCallback((next: Scenario) => {
    if (next.baseline.currentSku !== scenarioRef.current.baseline.currentSku) setFocusSku(null);
    scenarioRef.current = next;
    setScenario(next);
  }, []);
  const flow = useFlow({
    services: flowServices ?? createLiveFlowServices,
    scenario,
    getScenario,
    applyScenario: applyFlowScenario,
    advisor,
  });
  useEffect(() => {
    dayChoiceRef.current = flow.dayChoice;
  }, [flow.dayChoice]);
  useEffect(() => {
    confidenceRef.current = flow.confidence;
  }, [flow.confidence]);
  useEffect(() => {
    sourceRef.current = flow.source;
  }, [flow.source]);
  const closeAdvisor = useCallback(() => {
    setAdvisorOpen(false);
    document.getElementById('advisor-toggle')?.focus();
  }, []);
  // A card that waits for the admin's decision brings the panel back, so the advisor is never left waiting unseen.
  const pendingId = advisor.pending?.id ?? null;
  const [announcedId, setAnnouncedId] = useState<string | null>(null);
  if (pendingId !== announcedId) {
    setAnnouncedId(pendingId);
    if (pendingId !== null) setAdvisorOpen(true);
  }
  useEffect(() => {
    if (!notice) return undefined;
    // A notice with more to read than a few words stays longer.
    const timer = setTimeout(() => setNotice(null), notice.text.length > 120 ? 12_000 : 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  const patch = (change: Partial<Scenario>) => setScenario((s) => ({ ...s, ...change }));

  const exportScenario = () => {
    download('ai-capacity-scenario.json', serializeScenario(scenario), 'application/json');
    setNotice({ tone: 'success', text: 'Scenario saved to a file.' });
  };

  const readScenario = async (file: File | undefined) => {
    if (!file) return;
    const tooLarge = checkScenarioFile(file);
    if (tooLarge !== null) {
      setNotice({ tone: 'danger', text: tooLarge });
      return;
    }
    let result: ScenarioParseResult;
    try {
      result = parseScenario(await file.text());
    } catch {
      setNotice({ tone: 'danger', text: 'The file could not be read.' });
      return;
    }
    if (result.ok) {
      setScenario(result.scenario);
      scenarioRef.current = result.scenario;
      setFocusSku(null);
      setLastImport(null);
      // A plan from a file is the admin's own, unless it is only the placeholders saved as they were.
      flow.loadedFromFile(isStarterScenario(result.scenario));
      setNotice({ tone: 'success', text: ['Scenario loaded.', ...result.notes].join(' ') });
    } else {
      setNotice({ tone: 'danger', text: result.error });
    }
  };

  const copySummary = async () => {
    if (!planner.plan) return;
    const summary = withBuildLine(buildSummary(scenario, planner.plan, flow.confidence));
    try {
      await navigator.clipboard.writeText(summary);
      setNotice({ tone: 'success', text: 'Summary copied. Paste it into a ticket or an email.' });
    } catch {
      download('ai-capacity-summary.md', summary, 'text/markdown');
      setNotice({ tone: 'success', text: 'Copying is blocked here, so the summary was saved to a file.' });
    }
  };

  const { baseline, usage, policy } = scenario;
  const pad = (hour: number) => `${String(hour).padStart(2, '0')}:00`;

  // Until the load, the usage and the cost of a query rest on the admin's own data, the forecast is only a preview.
  const byHand = flow.acks.capacity || flow.acks.usage || flow.acks.cost;
  const waitingOn = flow.readiness.ready
    ? null
    : previewMessage({ models: flow.selected.length, byHand, missing: flow.readiness.missing });
  // The first forecast from the admin's own numbers is shown once it exists, not the placeholder's from before.
  const settling = flow.readiness.ready && planner.pending && showingPreview;
  const previewText = waitingOn ?? (settling ? 'Working out the forecast from your numbers…' : null);
  const preview = previewText !== null;
  if (preview !== showingPreview) setShowingPreview(preview);
  // With no model chosen and nothing entered by hand there is nothing of the admin's to forecast from: no forecast is shown, not even a greyed one.
  const chooseModel = flow.selected.length === 0 && !byHand && !flow.readiness.ready;

  // The dialog reads from the chosen source (FUAM to start) or takes hourly values by hand. What it applies stands in for the flow's own reading.
  const applyImportedLoad = (next: Baseline, info: BaselineImportInfo) => {
    // Growth is a planning assumption, not something the history says.
    const applied = { ...next, growthPct: baseline.growthPct };
    patch({ baseline: applied });
    setLastImport({ hourlyPct: next.hourlyPct, info });
    advisor.noteImportedLoad(applied, { source: info.source, stale: info.quality.stale });
    flow.noteImported({
      source: info.source,
      stale: info.quality.stale,
      sparse: info.quality.flags.includes('sparse'),
      windowDays: info.windowDays,
    });
  };

  const changeWorkload = (workloadId: string, change: Partial<Workload>) =>
    setScenario((s) => ({ ...s, workloads: s.workloads.map((w) => (w.id === workloadId ? { ...w, ...change } : w)) }));

  // What a query costs is held as a median and a tail; the admin thinks of it as an average.
  const changeProfile = (profileId: string, change: { mean?: number; queriesPerQuestion?: number }) =>
    setScenario((s) => ({
      ...s,
      profiles: s.profiles.map((p) =>
        p.id === profileId && p.kind === 'parametric'
          ? {
              ...p,
              ...(change.mean !== undefined ? daxFromMean(change.mean) : {}),
              ...(change.queriesPerQuestion !== undefined ? { queriesPerQuestion: change.queriesPerQuestion } : {}),
            }
          : p
      ),
    }));

  const changeAgent = (change: { counted?: boolean; cuSeconds?: number }) => setScenario((s) => withAgentCost(s, change));

  // A measurement of the data agent changes the plan the same way whoever asks: the advisor's tools read the plan as it is right now.
  const takeScenario = (next: Scenario) => {
    scenarioRef.current = next;
    setScenario(next);
  };
  const measurement: MeasurementApi = {
    load: (figures) => {
      const applied = withMeasurementFile(scenarioRef.current, figures);
      takeScenario(applied.scenario);
      return applied.notes;
    },
    type: (input) => takeScenario(withTypedMeasurement(scenarioRef.current, input)),
    remove: () => {
      const before = scenarioRef.current;
      const daxWasTheFile = before.profiles.some((p) => measuredDaxOf(p) !== null);
      takeScenario(withoutMeasurement(before));
      // The model's own history gives back the cost of a query that the measurement had replaced (not one the admin typed since).
      if (daxWasTheFile) flow.chooseHistory();
    },
  };

  const askAdvisorToProbe = (model: { id: string; name: string }) => {
    setAdvisorOpen(true);
    // Already open: the answer appears there, so the keyboard goes with it. Opening takes the focus itself.
    document.getElementById('advisor-message')?.focus();
    void advisor.send(probeMessage(model, probeSettingsRef.current));
  };

  // The admin's own questions: the app keeps the list, and the advisor's plan has to cover each of them.
  const askAdvisorToMeasureQuestions = (model: { id: string; name: string }, questions: MeasuredQuestion[]) => {
    questionsRef.current = questions;
    setAdvisorOpen(true);
    document.getElementById('advisor-message')?.focus();
    void advisor.send(questionsMessage(model, questions));
  };

  // On wide screens the steps scroll inside their own column; scrolling the page as well would move the forecast away.
  const reveal = (target: HTMLElement) => {
    const rail = target.closest('aside');
    if (rail && getComputedStyle(rail).overflowY === 'auto') {
      const top = target.getBoundingClientRect().top - rail.getBoundingClientRect().top + rail.scrollTop;
      rail.scrollTo?.({ top, behavior: 'smooth' });
    } else {
      target.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    }
  };

  // The preview says what it waits for; this takes the admin there, and to the first field to fill in.
  const goToStep = (step: StepKey) => {
    const card = document.getElementById(`step-${step}`);
    if (!card) return;
    reveal(card);
    // An explanation's “i” is not where the admin goes to fill in: the first field or button that is.
    card.querySelector<HTMLElement>('input:not([disabled]), select:not([disabled]), button:not([disabled]):not([data-explained])')?.focus({ preventScroll: true });
  };

  // The result says the data agent's own cost is not counted; this takes the admin to the choice.
  const showAgentCost = () => {
    const section = document.getElementById('agent-cost');
    if (!section) return;
    reveal(section);
    section.querySelector<HTMLElement>('input')?.focus({ preventScroll: true });
  };

  const enterByHand = () => {
    flow.enterAllByHand();
    // The placeholders of the starter plan are emptied for the admin to fill in; a plan from a file keeps its numbers.
    setScenario((s) => (isStarterScenario(s) ? withHandStarter(s) : s));
    // The steps turn into forms once the admin says so, after this render.
    setTimeout(() => goToStep('capacity'), 0);
  };
  const nextStep = flow.readiness.missing[0];
  // The explanations name the source the figures on screen came from: the dialog's, when it set the load, else the flow's own.
  const shownSource: BaselineSourceId = flow.imported !== null && flow.imported.source !== 'csv' ? flow.imported.source : flow.source;
  const previewAction =
    preview && flow.selected.length > 0 && nextStep !== undefined
      ? { label: `Go to step ${STEP_NUMBER[nextStep]}`, onClick: () => goToStep(nextStep) }
      : null;

  const page = (
    <div
      className="min-h-full"
      style={headerHeight === null ? undefined : ({ '--app-header-h': `${headerHeight}px` } as CSSProperties)}
    >
      <header
        ref={header}
        className={`sticky top-0 z-20 border-b border-border bg-background/95 backdrop-blur${advisorOpen ? ' min-[1800px]:pr-[calc(26rem+1.5rem)]' : ''}`}
      >
        <DisclaimerBar />
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-x-600 gap-y-200 px-600 pt-300">
          <div className="flex items-center gap-300 pb-300">
            <PlannerMark />
            <div>
              <h1 className="font-heading text-500 leading-500 font-bold">AI Capacity Planner</h1>
              <p className="text-200 leading-200 text-muted-foreground">
                Size Fabric capacity for AI-generated DAX
              </p>
            </div>
          </div>

          <div className="order-last w-full sm:order-none sm:w-auto">
            <Tabs label="Planner sections" tabs={TABS} value={tab} onChange={setTab} />
          </div>

          <div className="ml-auto flex items-center gap-200 pb-300">
            <input
              ref={importInput}
              type="file"
              accept=".json,application/json"
              className="sr-only"
              aria-label="Load a scenario file"
              tabIndex={-1}
              onChange={(event) => {
                void readScenario(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
            <Button size="sm" title="Load a scenario file" onClick={() => importInput.current?.click()}>
              <Upload aria-hidden="true" className="icon-size-200" />
              <span className="max-sm:sr-only">Load</span>
            </Button>
            <Button size="sm" title="Save the scenario to a file" onClick={exportScenario}>
              <Download aria-hidden="true" className="icon-size-200" />
              <span className="max-sm:sr-only">Save</span>
            </Button>
            <Button
              size="sm"
              onClick={() => void copySummary()}
              disabled={!planner.plan || preview || planner.pending}
              title={
                preview
                  ? 'Available once the forecast is a recommendation, not a preview'
                  : planner.pending
                    ? 'Available once the forecast has caught up with your last change'
                    : 'Copy a summary of the recommendation'
              }
            >
              <Copy aria-hidden="true" className="icon-size-200" />
              <span className="max-sm:sr-only">Copy summary</span>
            </Button>
            <Button
              id="advisor-toggle"
              size="sm"
              variant={advisorOpen ? 'primary' : 'secondary'}
              aria-pressed={advisorOpen}
              onClick={() => (advisorOpen ? closeAdvisor() : setAdvisorOpen(true))}
            >
              <Sparkles aria-hidden="true" className="icon-size-200" />
              Advisor
              {pendingId !== null && !advisorOpen ? (
                <>
                  <span aria-hidden="true" className="size-2 rounded-full bg-warning" />
                  <span className="sr-only">, waiting for your decision</span>
                </>
              ) : null}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
              onClick={toggleTheme}
            >
              {isDark ? (
                <Sun aria-hidden="true" className="icon-size-300" />
              ) : (
                <Moon aria-hidden="true" className="icon-size-300" />
              )}
            </Button>
          </div>
        </div>
      </header>

      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 top-20 z-50 flex justify-center px-400">
        {notice ? (
          <p
            role="status"
            className={`pointer-events-auto rounded-lg border px-400 py-200 text-300 shadow-md ${
              notice.tone === 'success'
                ? 'border-success/40 bg-card text-foreground'
                : 'border-destructive/50 bg-card text-destructive'
            }`}
          >
            {notice.text}
          </p>
        ) : null}
      </div>

      {/*
        Wide screens (1800 px and up) dock the advisor beside the planner, and the header keeps the width the page has. Narrower ones slide it over the page:
        while it is open the page makes room for it, so no forecast is hidden behind it, and stacks its columns when what is left is too narrow for two.
      */}
      <div className="min-[1800px]:flex min-[1800px]:items-start">
        <main
          className={`mx-auto w-full max-w-[1600px] px-600 py-600 min-[1800px]:min-w-0 min-[1800px]:flex-1${advisorOpen ? ' min-[1024px]:max-[1799.98px]:pr-[calc(26rem+1.5rem)]' : ''}`}
        >
          <TabPanel value="plan" active={tab === 'plan'}>
            <div className={`grid grid-cols-1 gap-600 ${advisorOpen ? 'min-[1720px]:grid-cols-[460px_minmax(0,1fr)]' : 'lg:grid-cols-[460px_minmax(0,1fr)]'}`}>
              {/* The room around the steps keeps the focus rings of the controls at the edge of the column from being cut by its scrolling. While the advisor is open beside a page too narrow for two columns, the forecast comes first: it is what the advisor's answers change, and the order of the page follows the order on the screen. */}
              {(forecastFirst ? (['forecast', 'rail'] as const) : (['rail', 'forecast'] as const)).map((part) =>
                part === 'rail' ? (
              <aside
                key="rail"
                aria-label="Scenario inputs"
                className={`flex flex-col gap-300 ${
                  advisorOpen
                    ? 'min-[1720px]:sticky min-[1720px]:top-[calc(var(--app-header-h,4.3125rem)+1.5rem)] min-[1720px]:-ml-200 min-[1720px]:max-h-[calc(100dvh-var(--app-header-h,4.3125rem)-3rem)] min-[1720px]:self-start min-[1720px]:overflow-y-auto min-[1720px]:px-200 min-[1720px]:pb-200'
                    : 'lg:sticky lg:top-[calc(var(--app-header-h,4.3125rem)+1.5rem)] lg:-ml-200 lg:max-h-[calc(100dvh-var(--app-header-h,4.3125rem)-3rem)] lg:self-start lg:overflow-y-auto lg:px-200 lg:pb-200'
                }`}
              >
                <FlowSteps
                  flow={flow}
                  scenario={scenario}
                  onWorkloadChange={changeWorkload}
                  onUsageChange={(u: UsagePattern) => patch({ usage: u })}
                  onMarginChange={(aiMarginPct: number) => setScenario((s) => ({ ...s, policy: { ...s.policy, aiMarginPct } }))}
                  onProfileChange={changeProfile}
                  onAgentChange={changeAgent}
                  measurement={measurement}
                  onBaselineChange={(b) => patch({ baseline: b })}
                  lastImport={lastImport}
                  otherLoadSummary={flow.load.status === 'ready' && flow.imported === null ? null : loadSummary(advisor.loadSource, baseline)}
                  advisorBusy={advisor.busy || advisor.pending !== null}
                  probes={advisor}
                  testSettings={probeSettings}
                  onTestSettingsChange={setProbeSettings}
                  onOpenImport={() => setImportOpen(true)}
                  onProbe={askAdvisorToProbe}
                  onPilot={() => setTab('calibrate')}
                  onEnterByHand={enterByHand}
                />

                <Collapsible
                  id="fine-tune"
                  title="Fine-tune the assumptions"
                  summary={`Peak hour ${pad(usage.peakHour)} · keep under ${policy.ceilingPct}%`}
                >
                  <div className="flex flex-col gap-500">
                    <section aria-labelledby="fine-tune-when" className="flex flex-col gap-200">
                      <h4 id="fine-tune-when" className="text-300 leading-300 font-semibold text-foreground">
                        How questions come in
                      </h4>
                      <UsageSection usage={usage} onChange={(u: UsagePattern) => patch({ usage: u })} />
                    </section>

                    <section aria-labelledby="fine-tune-headroom" className="flex flex-col gap-200">
                      <h4 id="fine-tune-headroom" className="text-300 leading-300 font-semibold text-foreground">
                        How the capacity is sized
                      </h4>
                      <PolicySection policy={policy} onChange={(p: Policy) => patch({ policy: p })} />
                    </section>

                    {baseline.preset === 'none' ? null : (
                      <section aria-labelledby="fine-tune-growth" className="flex flex-col gap-200">
                        <h4 id="fine-tune-growth" className="text-300 leading-300 font-semibold text-foreground">
                          The existing load
                        </h4>
                        <GrowthSection baseline={baseline} onChange={(b: Baseline) => patch({ baseline: b })} />
                      </section>
                    )}
                  </div>
                </Collapsible>

                <div>
                  <ResetButton
                    onReset={() => {
                      setScenario(defaultScenario());
                      scenarioRef.current = defaultScenario();
                      setFocusSku(null);
                      setLastImport(null);
                      flow.reset();
                    }}
                  />
                </div>
              </aside>
                ) : (
              <section key="forecast" id="forecast" tabIndex={-1} aria-label="Forecast" className="min-w-0">
                {chooseModel ? (
                  <ChooseModelCard />
                ) : (
                  <ResultsPanel
                    scenario={scenario}
                    planner={planner}
                    preview={previewText}
                    previewAction={previewAction}
                    confidence={flow.confidence}
                    onFocus={setFocusSku}
                    onCalibrate={() => setTab('calibrate')}
                    onMethod={() => setTab('method')}
                    onCountAgent={showAgentCost}
                    loadMode={flow.load.status === 'ready' && flow.imported === null ? flow.mode : null}
                    loadDay={flow.load.status === 'ready' && flow.imported === null && flow.profile?.days === 1 ? flow.profile.label : null}
                  />
                )}
              </section>
                )
              )}
            </div>
          </TabPanel>

          <TabPanel value="calibrate" active={tab === 'calibrate'}>
            <CalibrateView
              squeezed={advisorOpen}
              models={flow.selected}
              available={flow.testQueries}
              advisor={advisor}
              draft={calibrateDraft}
              onDraftChange={setCalibrateDraft}
              onMeasure={askAdvisorToMeasureQuestions}
              onOpenAdvisor={() => setAdvisorOpen(true)}
              onGoToPlan={() => setTab('plan')}
            />
          </TabPanel>

          <TabPanel value="method" active={tab === 'method'}>
            <MethodView squeezed={advisorOpen} />
          </TabPanel>
        </main>
        {advisorOpen ? <AdvisorPanel advisor={advisor} onClose={closeAdvisor} /> : null}
      </div>

      <BaselineImport
        open={importOpen}
        onClose={() => setImportOpen(false)}
        currentSku={flow.sku?.name ?? baseline.currentSku}
        preferredCapacityId={flow.capacity?.id ?? null}
        onApply={applyImportedLoad}
      />
    </div>
  );

  return <DataSourceContext.Provider value={shownSource}>{page}</DataSourceContext.Provider>;
}

export default App;
