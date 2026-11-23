import { Badge, type Tone } from '@/components/ui';
import type { EvidenceLevel } from '@/lib/advisor/contracts';

const EVIDENCE: Record<EvidenceLevel, { label: string; tone: Tone; meaning: string }> = {
  L0: { label: 'L0 · Not measured', tone: 'warning', meaning: 'Nothing about the model was measured: the cost of a query is typed by you, or not set yet.' },
  L1: { label: 'L1 · Model profile', tone: 'info', meaning: 'The semantic model’s structure was read, but what a query costs was not measured.' },
  L2: { label: 'L2 · Measured', tone: 'success', meaning: 'Cost measured on this model: from its history on the capacity, or from approved test queries.' },
  L3: { label: 'L3 · Pilot', tone: 'success', meaning: 'Cost measured in a pilot with real users.' },
};

/** How much evidence the cost per question rests on. */
export function EvidenceBadge({ level }: { level: EvidenceLevel }) {
  const { label, tone, meaning } = EVIDENCE[level];
  return (
    <span title={meaning}>
      <Badge tone={tone}>
        {label}
        <span className="sr-only">: {meaning}</span>
      </Badge>
    </span>
  );
}
