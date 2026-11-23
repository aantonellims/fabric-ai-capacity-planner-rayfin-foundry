import { CircleAlert, Info, TriangleAlert } from 'lucide-react';

import { Button } from '@/components/ui';
import type { NoticeAction, NoticeTone } from '@/lib/advisor/loop';
import { cn } from '@/lib/utils';

const TONE: Record<NoticeTone, string> = {
  info: 'border-border bg-muted/60 text-muted-foreground',
  warning: 'border-warning/40 bg-warning/10 text-foreground',
  error: 'border-destructive/50 bg-destructive/10 text-destructive',
};

const ICON = { info: Info, warning: TriangleAlert, error: CircleAlert } as const;

export function NoticeRow({
  tone,
  text,
  action,
  onNewConversation,
}: {
  tone: NoticeTone;
  text: string;
  action?: NoticeAction;
  onNewConversation: () => void;
}) {
  const Icon = ICON[tone];
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn('flex items-start gap-200 rounded-lg border px-300 py-200 text-200 leading-300', TONE[tone])}
    >
      <Icon aria-hidden="true" className="icon-size-200 mt-100-nudge shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-200">
        <p>{text}</p>
        {action === 'new-conversation' ? (
          <div>
            <Button size="sm" onClick={onNewConversation}>
              Start a new conversation
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
