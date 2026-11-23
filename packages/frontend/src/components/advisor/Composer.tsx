import { SendHorizontal, Square } from 'lucide-react';
import { useState, type KeyboardEvent, type Ref } from 'react';

import { InfoTip } from '@/components/Explain';
import { Button } from '@/components/ui';
import { explainAdvisorTokens } from '@/lib/explain/advisor';
import { MAX_MESSAGE_CHARS } from '@/lib/advisor/loop';

const COUNT = new Intl.NumberFormat('en-US');

/** The message box. Enter sends, Shift+Enter adds a line, and a decision on a card comes first. */
export function Composer({
  busy,
  blocked,
  usage,
  inputRef,
  onSend,
  onStop,
}: {
  busy: boolean;
  /** A card is waiting for the admin's decision. */
  blocked: boolean;
  usage: { inputTokens: number; outputTokens: number };
  inputRef: Ref<HTMLTextAreaElement>;
  onSend: (text: string) => void;
  onStop: () => void;
}) {
  const [text, setText] = useState('');
  const canSend = !busy && !blocked && text.trim().length > 0;

  const submit = () => {
    if (!canSend) return;
    onSend(text);
    setText('');
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };

  return (
    <form
      className="flex flex-col gap-200 border-t border-border p-300"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label htmlFor="advisor-message" className="sr-only">
        Message the advisor
      </label>
      <textarea
        id="advisor-message"
        ref={inputRef}
        rows={2}
        value={text}
        disabled={blocked}
        maxLength={MAX_MESSAGE_CHARS}
        placeholder={blocked ? 'Decide on the card above first.' : 'Ask about capacity, a model or a what-if'}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        className="max-h-48 min-h-16 w-full resize-none rounded-lg border border-input bg-card p-300 text-300 leading-300 text-foreground [field-sizing:content] placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground"
      />
      <div className="flex items-center justify-between gap-200">
        <div data-explains="" className="flex min-w-0 items-center gap-100">
          <p className="tabular min-w-0 text-200 leading-200 text-muted-foreground">
            {usage.inputTokens + usage.outputTokens > 0
              ? `Tokens this conversation: ${COUNT.format(usage.inputTokens)} in · ${COUNT.format(usage.outputTokens)} out`
              : 'Enter sends, Shift+Enter adds a line.'}
          </p>
          {usage.inputTokens + usage.outputTokens > 0 ? <InfoTip tip={explainAdvisorTokens(usage)} /> : null}
        </div>
        <div className="flex shrink-0 items-center gap-200">
          {busy ? (
            <Button size="sm" onClick={onStop}>
              <Square aria-hidden="true" className="icon-size-100" />
              Stop
            </Button>
          ) : null}
          <Button size="sm" variant="primary" type="submit" disabled={!canSend}>
            <SendHorizontal aria-hidden="true" className="icon-size-200" />
            Send
          </Button>
        </div>
      </div>
    </form>
  );
}
