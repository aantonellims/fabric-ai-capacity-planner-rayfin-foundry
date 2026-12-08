/**
 * State and behavior of the advisor chat: the messages, the tool loop for each message, the
 * approval cards the admin decides on, the probe run that follows an approved plan, and the facts
 * about the plan the panel shows (evidence level, where the existing load came from).
 *
 * The transport is only created when the first message is sent, so rendering the app never
 * touches the network.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useEventsConnection } from '@/hooks/use-events-connection';
import type { EvidenceLevel, MeasuredQuestion, ModelOutline, ProbeCostResult, ProbeCostSource, ProbeOrigin } from '@/lib/advisor/contracts';
import { ProbeCostResultSchema } from '@/lib/advisor/contracts';
import {
  MAX_MESSAGE_CHARS,
  runMessageLoop,
  type LoopHost,
  type NoticeAction,
  type NoticeTone,
  type TraceEntry,
} from '@/lib/advisor/loop';
import { applyScenarioPatch } from '@/lib/advisor/patch';
import { holdsProbeCost, probeCostPatch, probeTarget } from '@/lib/advisor/probe-apply';
import type { ProbeSettings } from '@/lib/advisor/probe-settings';
import type { AdvisorServices, ProbePlanView, ProbeRunSummary } from '@/lib/advisor/services';
import type { Confidence } from '@/lib/flow/confidence';
import {
  EMPTY_MARKS,
  costSignature,
  createToolState,
  describeLoad,
  effectiveEvidence,
  nextEvidenceMark,
  probeCostsCard,
  runTool,
  type AdvisorToolState,
  type AppliedPatch,
  type BaselineInfo,
  type CardOutcome,
  type LoadSource,
  type PatchApprovalHandle,
  type PatchOutcome,
  type ProbeApprovalHandle,
  type ProbeCostsCard,
  type ProfileView,
  type ScenarioMarks,
  type ToolContext,
  type ToolUi,
} from '@/lib/advisor/tools';
import type { AgentTransport } from '@/lib/advisor/transport';
import type { Baseline, Scenario } from '@/lib/planner/types';

export type CardStatus = 'pending' | 'accepted' | 'declined' | 'failed' | 'cancelled';
/** A change the advisor proposed can also end because the plan already had it: nothing to apply, nothing wrong. Only a patch card does. */
export type PatchCardStatus = CardStatus | 'unchanged';

export interface PatchCardData {
  title: string;
  rationale: string;
  evidenceLevel: EvidenceLevel;
  changes: string[];
  status: PatchCardStatus;
  /** Why a change could not be applied. */
  detail?: string;
}

/** Where an approved probe plan stands while its queries run, and what the run did. */
export interface ProbeRunCardState {
  done: number;
  total: number;
  /** The query pattern being run. */
  label: string;
  /** The admin pressed Stop on the card. */
  stopRequested: boolean;
  /** Set when the run is over. */
  summary: ProbeRunSummary | null;
}

export interface ProbePlanCardData {
  plan: ProbePlanView;
  status: CardStatus;
  detail?: string;
  /** Present once the plan was approved. */
  run?: ProbeRunCardState;
}

/**
 * Where the latest test queries stand, whoever asked for them: running, ran and waiting for their cost (the capacity
 * events record a query seconds after it ended, the Capacity Metrics app 15 to 60 minutes later), or with their cost
 * read. The step that asks for the test queries shows it, so the result is not only in the chat.
 */
export interface ProbeStatus {
  /** The chat card of the probe plan, so only the latest one offers to check. */
  messageId: string;
  modelArtifactId: string;
  modelName: string;
  /** The plan that was approved: for the admin's own questions, each question with its query. */
  plan: ProbePlanView;
  /** What the run did, once it is over: which queries ran, failed or were left out. */
  run: ProbeRunSummary | null;
  /** What it measures: test queries the advisor invented, or the admin's own questions. */
  origin: ProbeOrigin;
  /** Running; nothing could run; ran and waiting for the cost; or the cost is in. */
  phase: 'running' | 'not-run' | 'waiting' | 'ready';
  /** Where the cost is read back from: the capacity events of the accelerator, or the Capacity Metrics app. */
  via: ProbeCostSource;
  /** Queries that ran, of those planned. */
  ran: number;
  planned: number;
  finishedAt: string | null;
  checkedAt: string | null;
  /** A reading of the cost is in progress, or the app is still asking for it by itself: nothing for the admin to do. */
  reading: boolean;
  /** Why there is no cost yet, and whether waiting fixes it. */
  issue: { text: string; pending: boolean } | null;
  costs: ProbeCostsCard | null;
}

export type ProbeApplyResult = { ok: true; message: string } | { ok: false; message: string };

/** What a screen needs to show the latest test queries and let the admin use their cost. */
export type ProbeApi = Pick<AdvisorApi, 'probe' | 'checkProbeCosts' | 'applyProbeCosts' | 'holdsProbeCosts'>;

interface ProbeRecord {
  messageId: string;
  plan: ProbePlanView;
  /** Null while the queries run. */
  run: ProbeRunSummary | null;
  via: ProbeCostSource;
  done: number;
  total: number;
  finishedAt: string | null;
  checkedAt: string | null;
  checking: boolean;
  /** The app asks for the cost by itself, at the moments of {@link EVENTS_AUTO_CHECKS_MS}, and has not finished. */
  auto: boolean;
  issue: ProbeStatus['issue'];
  costs: ProbeCostsCard | null;
}

/**
 * After test queries read from the capacity events the app reads their cost by itself, at these moments after the run
 * (milliseconds): the accelerator records a query 10 to 20 seconds after it ended, so the first read is usually enough.
 */
export const EVENTS_AUTO_CHECKS_MS: readonly number[] = [25_000, 60_000, 120_000, 180_000];

function statusOf(record: ProbeRecord): ProbeStatus {
  const { plan, run, costs } = record;
  const phase: ProbeStatus['phase'] =
    run === null ? 'running' : costs !== null ? 'ready' : run.executed === 0 ? 'not-run' : 'waiting';
  return {
    messageId: record.messageId,
    modelArtifactId: plan.modelArtifactId,
    modelName: plan.modelName,
    plan,
    run,
    origin: plan.origin ?? 'test-queries',
    phase,
    via: record.via,
    ran: run ? run.executed : record.done,
    planned: record.total,
    finishedAt: record.finishedAt,
    checkedAt: record.checkedAt,
    reading: record.checking || record.auto,
    issue: record.issue,
    costs,
  };
}

export type ChatMessage =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'assistant'; text: string }
  | { id: string; kind: 'trace'; entry: TraceEntry }
  | { id: string; kind: 'patch'; card: PatchCardData }
  | { id: string; kind: 'probe-plan'; card: ProbePlanCardData }
  | { id: string; kind: 'model-profile'; profile: ProfileView; outline: ModelOutline | null }
  | { id: string; kind: 'probe-costs'; costs: ProbeCostsCard }
  | { id: string; kind: 'notice'; tone: NoticeTone; text: string; action?: NoticeAction };

export interface PendingApproval {
  id: string;
  kind: 'patch' | 'probe-plan';
}

export interface ServicesContext {
  /** The plan as it is right now. */
  getScenario: () => Scenario;
}

export interface UseAdvisorOptions {
  /** The agent connection, or a function that makes it on the first message. */
  transport: AgentTransport | (() => AgentTransport);
  /** The services the tools use, or a function that makes them on the first message. */
  services: AdvisorServices | ((context: ServicesContext) => AdvisorServices);
  /** The current plan, for what the panel shows. */
  scenario: Scenario;
  /** The plan as it is right now, for the tools. */
  getScenario: () => Scenario;
  /** What the admin chose in step 4 for a run of test queries (how many, how heavy). The plan the advisor proposes is built to match it. */
  getProbeSettings?: () => ProbeSettings;
  /** The questions the admin gave on the Calibrate tab: what a plan of their own questions has to cover. */
  getQuestions?: () => MeasuredQuestion[];
  /** What the app rated the evidence behind the forecast at (the flow's confidence), so the forecast the advisor quotes carries the score. */
  getConfidence?: () => Confidence | null;
  /** Puts the plan the admin approved in place. */
  applyScenario: (next: Scenario, applied: AppliedPatch) => void;
}

export interface AdvisorApi {
  messages: ChatMessage[];
  busy: boolean;
  /** What the advisor is doing right now, in a few words. */
  activity: string | null;
  /** The approval card waiting for the admin, if any. */
  pending: PendingApproval | null;
  usage: { inputTokens: number; outputTokens: number };
  evidenceLevel: EvidenceLevel;
  loadSource: LoadSource;
  /** From the last model the advisor inspected in this conversation. */
  modelProfile: ProfileView | null;
  modelOutline: ModelOutline | null;
  /** The summary of the last successful capacity load read. */
  lastBaselineInfo: BaselineInfo | null;
  /** The latest test queries, from the run to the cost: null before any. */
  probe: ProbeStatus | null;
  send(text: string): Promise<void>;
  /** Cancels the running message; the next one starts a new conversation. */
  stop(): void;
  newConversation(): void;
  /** Answers an approval card: true applies or approves, false skips or declines. */
  decide(messageId: string, accept: boolean): void;
  /** Stops the probe queries of an approved plan; the advisor is told what ran so far. */
  stopProbeRun(messageId: string): void;
  /** Reads what the latest test queries cost: from the capacity events of the accelerator when the app is connected to it, else from the Capacity Metrics app. Needs no message to the advisor. */
  checkProbeCosts(): Promise<void>;
  /** Puts the average cost of a query the test queries measured in the plan, as measured evidence. */
  applyProbeCosts(costs: ProbeCostsCard): ProbeApplyResult;
  /** The plan already uses the average these test queries measured. */
  holdsProbeCosts(costs: ProbeCostsCard): boolean;
  /** The admin imported the existing load from Fabric by hand: say where it came from, not "manual". */
  noteImportedLoad(baseline: Baseline, load: LoadSource): void;
  /**
   * The plan's cost per question was set from measurements outside the advisor (this capacity's history): record
   * the level it stands for. It holds only while the cost stays as it is in `scenario`.
   */
  noteCostEvidence(level: 'L1' | 'L2', scenario: Scenario): void;
}

interface RunHandle {
  cancelled: boolean;
  controller: AbortController;
}

interface Conversation {
  serverId: string | undefined;
  state: AdvisorToolState;
  /** The server side conversation may be out of step, so the next message starts a new one. */
  dirty: boolean;
  run: RunHandle | null;
  /** Approval cards the admin has not answered yet. */
  waiting: Map<string, (accepted: boolean) => void>;
  /** Probe runs in progress, by the id of their card. */
  probeRuns: Map<string, AbortController>;
}

interface Facts {
  modelProfile: ProfileView | null;
  modelOutline: ModelOutline | null;
  baselineInfo: BaselineInfo | null;
}

const NO_FACTS: Facts = { modelProfile: null, modelOutline: null, baselineInfo: null };

const STOPPED_TEXT = 'Stopped. Your next message starts a new conversation, so the advisor will not remember this one.';

function withStatus(message: ChatMessage, status: PatchCardStatus, detail: string | undefined): ChatMessage {
  if (message.kind === 'patch') return { ...message, card: { ...message.card, status, detail } };
  if (message.kind === 'probe-plan' && status !== 'unchanged') return { ...message, card: { ...message.card, status, detail } };
  return message;
}

function withRun(message: ChatMessage, change: (run: ProbeRunCardState) => ProbeRunCardState): ChatMessage {
  if (message.kind !== 'probe-plan' || !message.card.run) return message;
  return { ...message, card: { ...message.card, run: change(message.card.run) } };
}

function findPending(messages: ChatMessage[]): PendingApproval | null {
  for (const message of messages) {
    if ((message.kind === 'patch' || message.kind === 'probe-plan') && message.card.status === 'pending') {
      return { id: message.id, kind: message.kind };
    }
  }
  return null;
}

export function useAdvisor(options: UseAdvisorOptions): AdvisorApi {
  const { scenario } = options;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [usage, setUsage] = useState({ inputTokens: 0, outputTokens: 0 });
  const [marks, setMarksState] = useState<ScenarioMarks>(EMPTY_MARKS);
  const [facts, setFacts] = useState<Facts>(NO_FACTS);
  const [probeRecord, setProbeRecord] = useState<ProbeRecord | null>(null);

  const optionsRef = useRef(options);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const marksRef = useRef<ScenarioMarks>(EMPTY_MARKS);
  const counter = useRef(0);
  const transportRef = useRef<AgentTransport | null>(null);
  const servicesRef = useRef<AdvisorServices | null>(null);
  const conversationRef = useRef<Conversation | null>(null);
  const probeRef = useRef<ProbeRecord | null>(null);

  // Where a run's cost will be read from: the capacity events, when the app is connected to the accelerator.
  const connection = useEventsConnection();
  const viaRef = useRef<ProbeCostSource>('capacity-metrics');
  // The latest check of the probe costs, for the timers that ask again by themselves.
  const checkRef = useRef<() => Promise<void>>(async () => undefined);
  const autoChecks = useRef<ReturnType<typeof setTimeout>[]>([]);
  // The cost of the admin's own questions goes into the plan as soon as it is read, once for each plan that was run.
  const insertRef = useRef<(costs: ProbeCostsCard) => void>(() => undefined);

  useEffect(() => {
    optionsRef.current = options;
    viaRef.current = connection !== 'checking' && connection.kind === 'connected' ? 'events' : 'capacity-metrics';
  });

  const clearAutoChecks = useCallback(() => {
    autoChecks.current.forEach((timer) => clearTimeout(timer));
    autoChecks.current = [];
  }, []);
  useEffect(() => () => clearAutoChecks(), [clearAutoChecks]);

  /** The services, made on first use when they were given as a function. */
  const resolveServices = useCallback((): AdvisorServices => {
    const { services } = optionsRef.current;
    if (typeof services !== 'function') return services;
    servicesRef.current ??= services({ getScenario: () => optionsRef.current.getScenario() });
    return servicesRef.current;
  }, []);

  const nextId = useCallback(() => {
    counter.current += 1;
    return `m${counter.current}`;
  }, []);

  const setMarks = useCallback((next: ScenarioMarks) => {
    marksRef.current = next;
    if (mounted.current) setMarksState(next);
  }, []);

  const updateMessage = useCallback((id: string, change: (message: ChatMessage) => ChatMessage) => {
    if (mounted.current) setMessages((prev) => prev.map((m) => (m.id === id ? change(m) : m)));
  }, []);

  /** The latest test queries are tracked outside the conversation: what they measured stays true when it is reset. */
  const startProbe = useCallback((record: ProbeRecord) => {
    probeRef.current = record;
    if (mounted.current) setProbeRecord(record);
  }, []);
  const updateProbe = useCallback((planId: string, change: (record: ProbeRecord) => ProbeRecord) => {
    const record = probeRef.current;
    if (!record || record.plan.id !== planId) return;
    const next = change(record);
    probeRef.current = next;
    if (mounted.current) setProbeRecord(next);
  }, []);

  /**
   * Asks for the cost of a run again at the moments of {@link EVENTS_AUTO_CHECKS_MS}, until it is in or a read says it
   * will not come. The run's status says it is reading until the last of them is over, so the screen offers no button
   * while the app is still asking by itself.
   */
  const scheduleAutoChecks = useCallback(
    (planId: string) => {
      clearAutoChecks();
      updateProbe(planId, (r) => ({ ...r, auto: true }));
      const last = EVENTS_AUTO_CHECKS_MS.length - 1;
      autoChecks.current = EVENTS_AUTO_CHECKS_MS.map((delay, index) =>
        setTimeout(() => {
          const record = probeRef.current;
          if (!mounted.current || !record || record.plan.id !== planId || record.costs !== null) return;
          void checkRef.current().then(() => {
            if (index === last) updateProbe(planId, (r) => ({ ...r, auto: false }));
          });
        }, delay)
      );
    },
    [clearAutoChecks, updateProbe]
  );

  const newConversationObject = useCallback(
    (): Conversation => ({
      serverId: undefined,
      state: createToolState(),
      dirty: false,
      run: null,
      waiting: new Map(),
      probeRuns: new Map(),
    }),
    []
  );

  const current = useCallback((): Conversation => {
    if (!conversationRef.current) conversationRef.current = newConversationObject();
    return conversationRef.current;
  }, [newConversationObject]);

  /** Stops a run and answers whatever it is waiting for as "no". */
  const cancelRun = useCallback((conversation: Conversation) => {
    const run = conversation.run;
    if (run) {
      run.cancelled = true;
      run.controller.abort();
    }
    const cancelled = [...conversation.waiting];
    conversation.waiting.clear();
    if (cancelled.length > 0 && mounted.current) {
      const ids = new Set(cancelled.map(([id]) => id));
      setMessages((prev) => prev.map((m) => (ids.has(m.id) ? withStatus(m, 'cancelled', undefined) : m)));
    }
    for (const [, resolve] of cancelled) resolve(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const conversation = conversationRef.current;
      if (conversation) cancelRun(conversation);
    };
  }, [cancelRun]);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (text.length === 0 || busyRef.current) return;
      if (text.length > MAX_MESSAGE_CHARS) {
        setMessages((prev) => [
          ...prev,
          {
            id: nextId(),
            kind: 'notice',
            tone: 'error',
            text: `That message is too long. Keep it under ${MAX_MESSAGE_CHARS.toLocaleString('en-US')} characters.`,
          },
        ]);
        return;
      }
      busyRef.current = true;

      let conversation = current();
      const restarted = conversation.dirty && conversation.serverId !== undefined;
      if (conversation.dirty) {
        conversation = newConversationObject();
        conversationRef.current = conversation;
        setFacts(NO_FACTS);
      }
      const run: RunHandle = { cancelled: false, controller: new AbortController() };
      conversation.run = run;
      const active = conversation;
      let planChanged = false;

      const live = () => mounted.current && active.run === run && !run.cancelled;
      const add = (message: ChatMessage) => {
        if (live()) setMessages((prev) => [...prev, message]);
      };
      const setCard = (id: string, status: PatchCardStatus, detail?: string) => {
        updateMessage(id, (m) => {
          const existing = m.kind === 'patch' || m.kind === 'probe-plan' ? m.card.status : null;
          return existing === 'cancelled' ? m : withStatus(m, status, detail);
        });
      };

      const host: LoopHost = {
        conversationId: () => active.serverId,
        setConversationId: (id) => {
          active.serverId = id;
        },
        cancelled: () => run.cancelled || !mounted.current,
        assistant: (message) => add({ id: nextId(), kind: 'assistant', text: message }),
        trace: (entry) => {
          const id = nextId();
          add({ id, kind: 'trace', entry });
          return id;
        },
        updateTrace: (id, change) => {
          if (live()) updateMessage(id, (m) => (m.kind === 'trace' ? { ...m, entry: { ...m.entry, ...change } } : m));
        },
        notice: (tone, message, action) => add({ id: nextId(), kind: 'notice', tone, text: message, action }),
        usage: (inputTokens, outputTokens) => {
          if (live()) {
            setUsage((prev) => ({
              inputTokens: prev.inputTokens + inputTokens,
              outputTokens: prev.outputTokens + outputTokens,
            }));
          }
        },
        activity: (label) => {
          if (live()) setActivity(label);
        },
        markDirty: () => {
          active.dirty = true;
        },
        restartConversation: () => {
          active.serverId = undefined;
          active.dirty = false;
        },
      };

      const inertHandle = (): ProbeApprovalHandle => ({
        answer: Promise.resolve(false),
        settle: () => undefined,
        startRun: () => ({ signal: new AbortController().signal, progress: () => undefined, finish: () => undefined }),
      });

      /** Shows a card that waits for the admin; the promise says what they answered. */
      const waitFor = (id: string, message: ChatMessage): Promise<boolean> => {
        const answer = new Promise<boolean>((resolve) => {
          active.waiting.set(id, resolve);
        });
        add(message);
        return answer;
      };

      const ui: ToolUi = {
        showProfile: (profile, outline) => add({ id: nextId(), kind: 'model-profile', profile, outline }),
        showProbeCosts: (costs) => {
          add({ id: nextId(), kind: 'probe-costs', costs });
          updateProbe(costs.planId, (r) => ({ ...r, checking: false, auto: false, checkedAt: new Date().toISOString(), issue: null, costs }));
          insertRef.current(costs);
        },
        askPatchApproval: (card): PatchApprovalHandle => {
          if (!live()) return inertHandle();
          const id = nextId();
          const answer = waitFor(id, { id, kind: 'patch', card: { ...card, status: 'pending' } });
          return { answer, settle: (outcome: PatchOutcome, detail?: string) => setCard(id, outcome, detail) };
        },
        showUnchangedPatch: (card) => add({ id: nextId(), kind: 'patch', card: { ...card, status: 'unchanged' } }),
        askProbeApproval: (plan): ProbeApprovalHandle => {
          if (!live()) return inertHandle();
          const id = nextId();
          const answer = waitFor(id, { id, kind: 'probe-plan', card: { plan, status: 'pending' } });
          return {
            answer,
            settle: (outcome: CardOutcome, detail?: string) => setCard(id, outcome, detail),
            startRun: () => {
              const controller = new AbortController();
              active.probeRuns.set(id, controller);
              startProbe({
                messageId: id,
                plan,
                run: null,
                via: viaRef.current,
                done: 0,
                total: plan.totalExecutions,
                finishedAt: null,
                checkedAt: null,
                checking: false,
                auto: false,
                issue: null,
                costs: null,
              });
              return {
                signal: controller.signal,
                progress: (p) => {
                  updateMessage(id, (m) => withRun(m, (r) => ({ ...r, done: p.done, total: p.total, label: p.label })));
                  updateProbe(plan.id, (r) => ({ ...r, done: p.done, total: p.total }));
                  if (live()) setActivity(`Running probe queries (${p.done} of ${p.total})…`);
                },
                finish: (summary) => {
                  active.probeRuns.delete(id);
                  updateMessage(id, (m) =>
                    withRun(m, (r) => ({ ...r, done: Math.max(0, r.total - summary.skipped), label: '', summary }))
                  );
                  updateProbe(plan.id, (r) => ({
                    ...r,
                    run: summary,
                    done: Math.max(0, r.total - summary.skipped),
                    finishedAt: summary.endedAt ?? new Date().toISOString(),
                    issue: summary.executed === 0 ? { text: summary.errors[0] ?? 'No test query could run.', pending: false } : null,
                  }));
                  if (summary.executed > 0 && viaRef.current === 'events') scheduleAutoChecks(plan.id);
                },
              };
            },
          };
        },
      };

      const context: ToolContext = {
        services: resolveServices(),
        state: active.state,
        ui,
        getScenario: () => optionsRef.current.getScenario(),
        applyScenario: (next, applied) => {
          planChanged = true;
          optionsRef.current.applyScenario(next, applied);
        },
        getMarks: () => marksRef.current,
        setMarks,
        getProbeSettings: optionsRef.current.getProbeSettings,
        getQuestions: optionsRef.current.getQuestions,
        getConfidence: () => optionsRef.current.getConfidence?.() ?? null,
        changed: () => {
          if (live()) {
            setFacts({
              modelProfile: active.state.modelProfile,
              modelOutline: active.state.modelOutline,
              baselineInfo: active.state.baselineInfo,
            });
          }
        },
        signal: run.controller.signal,
      };

      setBusy(true);
      const restartNotice: ChatMessage[] = restarted
        ? [
            {
              id: nextId(),
              kind: 'notice',
              tone: 'info',
              text: 'Started a new conversation. The advisor does not remember the messages above.',
            },
          ]
        : [];
      const userMessage: ChatMessage = { id: nextId(), kind: 'user', text };
      setMessages((prev) => [...prev, ...restartNotice, userMessage]);

      try {
        transportRef.current ??=
          typeof optionsRef.current.transport === 'function' ? optionsRef.current.transport() : optionsRef.current.transport;
        await runMessageLoop({
          text,
          transport: transportRef.current,
          runTool: (name, argsJson) => runTool(name, argsJson, context),
          host,
          planChanged: () => planChanged,
        });
      } catch {
        // The loop reports problems itself; this only guards against a bug leaving the panel busy.
        active.dirty = true;
        add({ id: nextId(), kind: 'notice', tone: 'error', text: 'The advisor stopped unexpectedly. Try again.' });
      } finally {
        if (active.run === run) {
          active.run = null;
          busyRef.current = false;
          if (mounted.current) {
            setBusy(false);
            setActivity(null);
          }
        }
      }
    },
    [current, newConversationObject, nextId, resolveServices, scheduleAutoChecks, setMarks, startProbe, updateMessage, updateProbe]
  );

  const stop = useCallback(() => {
    const conversation = conversationRef.current;
    if (!conversation?.run) return;
    cancelRun(conversation);
    conversation.dirty = true;
    conversation.run = null;
    busyRef.current = false;
    setBusy(false);
    setActivity(null);
    setMessages((prev) => [...prev, { id: nextId(), kind: 'notice', tone: 'info', text: STOPPED_TEXT }]);
  }, [cancelRun, nextId]);

  const newConversation = useCallback(() => {
    const old = conversationRef.current;
    if (old) cancelRun(old);
    conversationRef.current = newConversationObject();
    busyRef.current = false;
    setBusy(false);
    setActivity(null);
    setMessages([]);
    setUsage({ inputTokens: 0, outputTokens: 0 });
    setFacts(NO_FACTS);
  }, [cancelRun, newConversationObject]);

  const decide = useCallback((messageId: string, accept: boolean) => {
    const conversation = conversationRef.current;
    const resolve = conversation?.waiting.get(messageId);
    if (!conversation || !resolve) return;
    conversation.waiting.delete(messageId);
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== messageId) return m;
        if (m.kind === 'probe-plan' && accept) {
          const run: ProbeRunCardState = { done: 0, total: m.card.plan.totalExecutions, label: '', stopRequested: false, summary: null };
          return { ...m, card: { ...m.card, status: 'accepted', detail: undefined, run } };
        }
        return withStatus(m, accept ? 'accepted' : 'declined', undefined);
      })
    );
    resolve(accept);
  }, []);

  const stopProbeRun = useCallback(
    (messageId: string) => {
      const controller = conversationRef.current?.probeRuns.get(messageId);
      if (!controller) return;
      controller.abort();
      updateMessage(messageId, (m) => withRun(m, (r) => ({ ...r, stopRequested: true })));
    },
    [updateMessage]
  );

  const noteImportedLoad = useCallback(
    (baseline: Baseline, load: LoadSource) => {
      setMarks({ ...marksRef.current, load: { ...load, snapshot: baseline } });
    },
    [setMarks]
  );

  const noteCostEvidence = useCallback(
    (level: 'L1' | 'L2', next: Scenario) => {
      setMarks({ ...marksRef.current, evidence: { level, signature: costSignature(next) } });
    },
    [setMarks]
  );

  const checkProbeCosts = useCallback(async () => {
    const record = probeRef.current;
    const run = record?.run;
    if (!record || !run || run.executed === 0 || record.checking) return;
    const { plan } = record;
    updateProbe(plan.id, (r) => ({ ...r, checking: true }));

    const unreadable: ProbeCostResult = { ok: false, code: 'error', message: 'The probe costs could not be read.', remedy: null };
    let result: ProbeCostResult;
    try {
      const parsed = ProbeCostResultSchema.safeParse(await resolveServices().readProbeCosts(plan, run));
      result = parsed.success ? parsed.data : unreadable;
    } catch {
      result = unreadable;
    }

    const checkedAt = new Date().toISOString();
    // What the read says it came from decides what the screen tells the admin to wait for (a read of the events that
    // failed can fall back to the Capacity Metrics app).
    const via = result.source;
    if (result.ok) {
      const costs = probeCostsCard(plan, result);
      updateProbe(plan.id, (r) => ({ ...r, via: via ?? r.via, checking: false, auto: false, checkedAt, issue: null, costs }));
      if (mounted.current) setMessages((prev) => [...prev, { id: nextId(), kind: 'probe-costs', costs }]);
      insertRef.current(costs);
      return;
    }
    const pending = result.code === 'pending-refresh';
    // A read that says the cost will not come needs no more of the timers that ask again.
    if (!pending) clearAutoChecks();
    const text = pending ? result.message : [result.message, result.remedy].filter(Boolean).join(' ');
    updateProbe(plan.id, (r) => ({ ...r, via: via ?? r.via, checking: false, auto: pending ? r.auto : false, checkedAt, issue: { text, pending } }));
  }, [clearAutoChecks, nextId, resolveServices, updateProbe]);

  useEffect(() => {
    checkRef.current = checkProbeCosts;
  }, [checkProbeCosts]);

  const applyProbeCosts = useCallback(
    (costs: ProbeCostsCard): ProbeApplyResult => {
      const { getScenario, applyScenario } = optionsRef.current;
      const before = getScenario();
      const target = probeTarget(before, costs.modelArtifactId);
      if (!target) {
        return { ok: false, message: `Choose ${costs.modelName} in step 1, so the plan has a place for its cost.` };
      }
      const patch = probeCostPatch(costs, target);
      const result = applyScenarioPatch(before, patch, { importedLoad: null });
      if (!result.ok) return { ok: false, message: result.reason };
      if (result.unchanged) {
        // The plan holds this average to the precision it shows: nothing to change, but the admin used the measurement, so the evidence follows it.
        setMarks({ ...marksRef.current, evidence: nextEvidenceMark(before, before, marksRef.current.evidence, 'L2') });
        return { ok: true, message: 'The plan already uses this cost.' };
      }
      applyScenario(result.scenario, { title: patch.title, changes: result.changes, skuChanged: false, by: 'admin' });
      setMarks({ ...marksRef.current, evidence: nextEvidenceMark(before, result.scenario, marksRef.current.evidence, 'L2') });
      return { ok: true, message: result.changes.join('; ') };
    },
    [setMarks]
  );

  const holdsProbeCosts = (costs: ProbeCostsCard) => holdsProbeCost(scenario, costs);

  const insertedCosts = useRef(new Set<string>());
  useEffect(() => {
    insertRef.current = (costs) => {
      if (costs.plan?.questions === undefined || insertedCosts.current.has(costs.planId)) return;
      insertedCosts.current.add(costs.planId);
      if (holdsProbeCost(optionsRef.current.getScenario(), costs)) return;
      const result = applyProbeCosts(costs);
      if (!result.ok && mounted.current) {
        setMessages((prev) => [...prev, { id: nextId(), kind: 'notice', tone: 'error', text: `The cost of your questions could not be put in the plan. ${result.message}` }]);
      }
    };
  }, [applyProbeCosts, nextId]);

  const pending = findPending(messages);

  const evidenceLevel = useMemo(() => effectiveEvidence(scenario, marks.evidence), [scenario, marks.evidence]);
  const loadSource = useMemo(() => describeLoad(scenario, marks.load), [scenario, marks.load]);

  return {
    messages,
    busy,
    activity,
    pending,
    usage,
    evidenceLevel,
    loadSource,
    modelProfile: facts.modelProfile,
    modelOutline: facts.modelOutline,
    lastBaselineInfo: facts.baselineInfo,
    probe: probeRecord ? statusOf(probeRecord) : null,
    send,
    stop,
    newConversation,
    decide,
    stopProbeRun,
    checkProbeCosts,
    applyProbeCosts,
    holdsProbeCosts,
    noteImportedLoad,
    noteCostEvidence,
  };
}
