import { LoaderCircle } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';

import type { AdvisorApi, ChatMessage } from '@/hooks/use-advisor';

import { Markdown } from './Markdown';
import { ModelProfileCard } from './ModelProfileCard';
import { NoticeRow } from './NoticeRow';
import { ProbeCostsCard } from './ProbeCostsCard';
import { ProbePlanCard } from './ProbePlanCard';
import { ScenarioPatchCard } from './ScenarioPatchCard';
import { SUGGESTIONS } from './suggestions';
import { TraceRow } from './TraceRow';

function EmptyState({ disabled, onSuggest }: { disabled: boolean; onSuggest: (message: string) => void }) {
  return (
    <div className="flex flex-col gap-400 py-200">
      <p className="text-300 leading-400 text-muted-foreground">
        I read your capacity&apos;s load, profile a semantic model and suggest what to change in the plan. I never
        change the plan without your approval.
      </p>
      <ul aria-label="Suggestions" className="flex flex-col gap-200">
        {SUGGESTIONS.map((suggestion) => (
          <li key={suggestion.label}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSuggest(suggestion.message)}
              className="w-full rounded-lg border border-input bg-card px-300 py-200 text-left text-300 leading-300 text-card-foreground transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {suggestion.label}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Message({
  message,
  advisor,
}: {
  message: ChatMessage;
  advisor: Pick<
    AdvisorApi,
    'decide' | 'stopProbeRun' | 'newConversation' | 'probe' | 'checkProbeCosts' | 'applyProbeCosts' | 'holdsProbeCosts'
  >;
}) {
  switch (message.kind) {
    case 'user':
      return (
        <div className="flex justify-end">
          <p className="max-w-[85%] rounded-xl rounded-br-sm bg-primary px-300 py-200 text-300 leading-400 whitespace-pre-wrap text-primary-foreground [overflow-wrap:anywhere]">
            <span className="sr-only">You: </span>
            {message.text}
          </p>
        </div>
      );
    case 'assistant':
      return (
        <div className="rounded-xl rounded-bl-sm border border-border bg-card px-300 py-200 text-card-foreground">
          <span className="sr-only">Advisor: </span>
          <Markdown text={message.text} />
        </div>
      );
    case 'trace':
      return <TraceRow entry={message.entry} />;
    case 'patch':
      return <ScenarioPatchCard card={message.card} onDecide={(accept) => advisor.decide(message.id, accept)} />;
    case 'probe-plan':
      return (
        <ProbePlanCard
          card={message.card}
          probe={advisor.probe?.messageId === message.id ? advisor.probe : null}
          onDecide={(accept) => advisor.decide(message.id, accept)}
          onStop={() => advisor.stopProbeRun(message.id)}
          onCheck={() => void advisor.checkProbeCosts()}
        />
      );
    case 'model-profile':
      return <ModelProfileCard profile={message.profile} outline={message.outline} />;
    case 'probe-costs':
      return (
        <ProbeCostsCard
          costs={message.costs}
          inPlan={advisor.holdsProbeCosts(message.costs)}
          onUse={() => advisor.applyProbeCosts(message.costs)}
        />
      );
    case 'notice':
      return (
        <NoticeRow
          tone={message.tone}
          text={message.text}
          action={message.action}
          onNewConversation={advisor.newConversation}
        />
      );
  }
}

export function MessageList({
  advisor,
  onSuggest,
}: {
  advisor: Pick<
    AdvisorApi,
    | 'messages'
    | 'busy'
    | 'activity'
    | 'decide'
    | 'stopProbeRun'
    | 'newConversation'
    | 'probe'
    | 'checkProbeCosts'
    | 'applyProbeCosts'
    | 'holdsProbeCosts'
  >;
  onSuggest: (message: string) => void;
}) {
  const { messages, busy, activity } = advisor;
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  // Keep the newest message in view unless the admin scrolled up to read.
  useLayoutEffect(() => {
    const element = list.current;
    if (element && following.current) element.scrollTop = element.scrollHeight;
  }, [messages, busy]);

  return (
    <div
      ref={list}
      role="log"
      aria-live="polite"
      aria-relevant="additions"
      aria-label="Conversation"
      // A scrollable region has to be reachable with the keyboard.
      tabIndex={0}
      onScroll={(event) => {
        const element = event.currentTarget;
        following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
      }}
      className="flex min-h-0 flex-1 flex-col gap-300 overflow-y-auto px-400 py-300"
    >
      {messages.length === 0 && !busy ? <EmptyState disabled={busy} onSuggest={onSuggest} /> : null}
      {messages.map((message) => (
        <Message key={message.id} message={message} advisor={advisor} />
      ))}
      {busy ? (
        <p className="flex items-center gap-200 text-200 leading-300 text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="icon-size-200 animate-spin" />
          {activity ?? 'Working…'}
        </p>
      ) : null}
    </div>
  );
}
