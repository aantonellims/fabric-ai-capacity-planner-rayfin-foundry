import { Explain, InfoTip } from '@/components/Explain';
import { Badge, type Tone } from '@/components/ui';
import type { ModelOutline, RiskFlag } from '@/lib/advisor/contracts';
import type { ProfileView } from '@/lib/advisor/tools';
import { explainComplexity, explainOutline, explainProfileFacts, explainRiskFlags } from '@/lib/explain/advisor';

import { EvidenceBadge } from './EvidenceBadge';
import { CARD_CLASS, EYEBROW_CLASS } from './styles';

const SEVERITY: Record<RiskFlag['severity'], { label: string; tone: Tone }> = {
  high: { label: 'High', tone: 'danger' },
  warn: { label: 'Watch', tone: 'warning' },
  info: { label: 'Note', tone: 'neutral' },
};
const SEVERITY_ORDER: RiskFlag['severity'][] = ['high', 'warn', 'info'];

const CONFIDENCE_TONE: Record<ProfileView['confidence'], Tone> = {
  low: 'warning',
  medium: 'info',
  high: 'success',
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const upperFirst = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The tables and measures the advisor can see, which it uses to write the probe queries. */
function OutlineDetails({ outline }: { outline: ModelOutline }) {
  return (
    <details data-explains="" className="text-200 leading-300">
      <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
        What the advisor can see: {plural(outline.tables.length, 'table')}, {plural(outline.measures.length, 'measure')}
      </summary>
      <div className="mt-100 flex items-center gap-100 text-muted-foreground">
        <span>The tables and measures it writes the test queries from.</span>
        <InfoTip tip={explainOutline({ tables: outline.tables.length, measures: outline.measures.length })} label="what the advisor can see" />
      </div>
      <ul aria-label="Tables" className="mt-100 flex max-h-48 flex-col gap-100 overflow-auto text-muted-foreground" tabIndex={0}>
        {outline.tables.map((table) => (
          <li key={table.name} className="[overflow-wrap:anywhere]">
            <span className="font-medium text-foreground">{table.name}</span> · {table.kind}
            {table.storageMode ? ` · ${table.storageMode}` : ''} · {plural(table.columnCount, 'column')}
            {table.measureCount > 0 ? ` · ${plural(table.measureCount, 'measure')}` : ''}
          </li>
        ))}
      </ul>
      {outline.truncated ? (
        <p className="mt-100 text-muted-foreground">The outline was cut to fit; the model has more than this.</p>
      ) : null}
    </details>
  );
}

/** What the advisor learned about a semantic model's structure. A ranking aid, not a CU figure. */
export function ModelProfileCard({ profile, outline }: { profile: ProfileView; outline?: ModelOutline | null }) {
  const score = Math.round(Math.min(100, Math.max(0, profile.complexityScore)));
  const flags = SEVERITY_ORDER.flatMap((severity) => profile.riskFlags.filter((flag) => flag.severity === severity));

  return (
    <section aria-label={`Model profile: ${profile.modelName}`} className={`${CARD_CLASS} border-border`}>
      <div className="flex flex-wrap items-center gap-200">
        <span className={EYEBROW_CLASS}>Model profile</span>
        <EvidenceBadge level={profile.evidenceLevel} />
      </div>
      <h3 className="font-heading text-400 leading-400 font-semibold text-foreground [overflow-wrap:anywhere]">
        {profile.modelName}
      </h3>

      <div className="flex flex-col gap-100">
        <div className="flex items-baseline justify-between gap-200 text-200 leading-200">
          <span className="font-medium text-foreground">Complexity</span>
          <span className="tabular text-muted-foreground">
            <Explain tip={explainComplexity(score)}>{score} of 100</Explain>
          </span>
        </div>
        <div
          role="meter"
          aria-label="Complexity score"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={score}
          aria-valuetext={`${score} of 100`}
          className="h-200 overflow-hidden rounded-sm bg-muted"
        >
          <div className="h-full bg-series-dax" style={{ width: `${score}%` }} />
        </div>
        <p className="text-200 leading-200 text-muted-foreground">
          Higher means a query tends to cost more capacity. It ranks models; it is not a CU figure.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-200">
        <Badge tone={CONFIDENCE_TONE[profile.confidence]}>Confidence: {profile.confidence}</Badge>
      </div>

      {profile.facts.length > 0 ? (
        <div className="flex flex-col gap-100">
          <p className="flex items-center gap-100 text-200 leading-200 font-medium text-foreground">
            What was read <InfoTip tip={explainProfileFacts()} label="what was read" />
          </p>
          <ul data-explains="" className="flex list-disc flex-col gap-100 pl-500 text-200 leading-300 text-muted-foreground">
            {profile.facts.map((fact) => (
              <li key={fact} className="[overflow-wrap:anywhere]">
                {fact}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {profile.unknowns.length > 0 ? (
        <div className="flex flex-col gap-100">
          <p className="text-200 leading-200 font-medium text-foreground">Could not be read</p>
          <ul className="flex list-disc flex-col gap-100 pl-500 text-200 leading-300 text-muted-foreground">
            {profile.unknowns.map((unknown) => (
              <li key={unknown} className="[overflow-wrap:anywhere]">
                <span className="text-foreground">{upperFirst(unknown)}</span>
                {profile.whyUnknown[unknown] ? `: ${profile.whyUnknown[unknown]}` : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {flags.length > 0 ? (
        <div className="flex flex-col gap-100">
          <p className="flex items-center gap-100 text-200 leading-200 font-medium text-foreground">
            Risk flags <InfoTip tip={explainRiskFlags()} label="the risk flags" />
          </p>
          <ul data-explains="" className="flex flex-col gap-200">
            {flags.map((flag) => (
              <li key={`${flag.code}-${flag.evidence}`} className="flex flex-col gap-100 text-200 leading-300">
                <div className="flex flex-wrap items-center gap-200">
                  <Badge tone={SEVERITY[flag.severity].tone}>{SEVERITY[flag.severity].label}</Badge>
                  <span className="min-w-0 text-foreground [overflow-wrap:anywhere]">{flag.message}</span>
                </div>
                <span className="text-muted-foreground [overflow-wrap:anywhere]">{flag.evidence}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {profile.rationale.length > 0 ? (
        <details className="text-200 leading-300">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Why this score</summary>
          {/* This list is the explanation of the score above: the points each part of the model adds. */}
          <ul data-explains="" className="mt-100 flex list-disc flex-col gap-100 pl-500 text-muted-foreground">
            {profile.rationale.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </details>
      ) : null}

      {outline ? <OutlineDetails outline={outline} /> : null}
    </section>
  );
}
