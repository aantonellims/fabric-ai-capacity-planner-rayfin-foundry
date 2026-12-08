import { useRef, useState } from 'react';

import { InfoTip } from '@/components/Explain';
import { Button, DateField, NumberField, SelectField } from '@/components/ui';
import { explainMeasureAgent, explainMeasuredFigure } from '@/lib/explain/cost';
import { METHOD_NAME } from '@/lib/planner/agent-basis';
import type { TypedMeasurement } from '@/lib/planner/agent-cost';
import { checkMeasurementFile, figuresOf, parseMeasurement, type MeasurementFigures } from '@/lib/planner/measurement';
import type { AgentMeasured } from '@/lib/planner/types';

/** What step 4 can do with a measurement of the data agent: all of it changes the plan, and nothing else of it. */
export interface MeasurementApi {
  /** Takes a measurement file's figures into the plan. Answers what the plan could not take from it, in sentences. */
  load: (figures: MeasurementFigures) => string[];
  /** Takes a figure the admin measured and typed with its basis. */
  type: (input: TypedMeasurement) => void;
  /** Back to not measured. */
  remove: () => void;
}

const METHODS = (Object.keys(METHOD_NAME) as AgentMeasured['method'][]).map((value) => ({ value, label: METHOD_NAME[value] }));

const todayUtc = () => new Date().toISOString().slice(0, 10);

/** A real calendar day written `YYYY-MM-DD`. */
function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

function MeasuredFigureForm({ today, onUse }: { today: string; onUse: (input: TypedMeasurement) => void }) {
  const [cuSeconds, setCuSeconds] = useState(0);
  const [questions, setQuestions] = useState(0);
  const [day, setDay] = useState('');
  const [method, setMethod] = useState<AgentMeasured['method']>('script');
  const valid = cuSeconds > 0 && Number.isInteger(questions) && questions >= 1 && isDay(day) && day <= today;

  return (
    <div role="group" aria-label="A measured figure" className="flex flex-col gap-200 rounded-lg bg-muted p-300">
      <div className="flex items-center gap-100">
        <span className="text-200 leading-200 font-medium text-foreground">A measured figure</span>
        <InfoTip tip={explainMeasuredFigure()} />
      </div>
      <div className="grid grid-cols-2 gap-300">
        <NumberField label="Mean CU-s per question" unit="CU-s" blankWhenZero placeholder="Not given" min={0} max={10_000_000} value={cuSeconds} onChange={setCuSeconds} />
        <NumberField label="Questions it is the mean of" integer blankWhenZero placeholder="Not given" min={0} max={1_000_000} value={questions} onChange={setQuestions} />
        <DateField label="Date measured" value={day} max={today} onChange={setDay} />
        <SelectField label="Measured with" value={method} onChange={setMethod} options={METHODS} />
      </div>
      <p className="text-200 leading-300 text-muted-foreground">Without the number of questions and the day it is only a number you typed, above.</p>
      <div>
        <Button size="sm" variant="primary" disabled={!valid} onClick={() => onUse({ cuSeconds, questions, measuredOn: day, method })}>
          Use this figure
        </Button>
      </div>
    </div>
  );
}

/**
 * Where a measurement of the data agent comes in: the file that `scripts/measure-data-agent.mjs` writes, or a figure the admin
 * measured and types with how many questions it is the mean of, the day and what measured it. A file that cannot be used is
 * refused with one sentence and nothing changes; this never throws.
 */
export function AgentMeasurement({ measured, api, today = todayUtc() }: { measured: AgentMeasured | null; api: MeasurementApi; today?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const loadButton = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [typing, setTyping] = useState(false);

  const read = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setNotes([]);
    const tooLarge = checkMeasurementFile(file);
    if (tooLarge !== null) {
      setError(tooLarge);
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      setError('The file could not be read.');
      return;
    }
    const parsed = parseMeasurement(text);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setNotes(api.load(figuresOf(parsed.measurement)));
  };

  return (
    <div role="group" aria-label="Measure the data agent" className="flex flex-col gap-200 rounded-lg border border-border p-300">
      <div className="flex items-center gap-100">
        <h4 className="text-300 leading-300 font-medium text-foreground">Measure the data agent</h4>
        <InfoTip tip={explainMeasureAgent()} />
      </div>
      <p className="text-200 leading-300 text-muted-foreground">
        The way to size an agent is to measure it: scripts/measure-data-agent.mjs (see docs/measuring-data-agents.md) asks it your questions and writes a file. Load the file here.
      </p>
      <div className="flex flex-wrap gap-200">
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          className="sr-only"
          aria-label="Load a measurement file"
          tabIndex={-1}
          onChange={(event) => {
            void read(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
        <Button ref={loadButton} size="sm" onClick={() => input.current?.click()}>
          Load a measurement
        </Button>
        <Button size="sm" variant="ghost" aria-expanded={typing} onClick={() => setTyping((open) => !open)}>
          I have a measured figure
        </Button>
        {measured ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              // What was said of the last file is not true of what is left, and the button that was pressed goes: the keyboard stays here.
              setError(null);
              setNotes([]);
              loadButton.current?.focus();
              api.remove();
            }}
          >
            Remove the measurement
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-200 leading-300 text-destructive">
          {error}
        </p>
      ) : null}
      {notes.map((note) => (
        <p key={note} role="status" className="rounded-lg bg-muted p-300 text-200 leading-300 text-foreground">
          {note}
        </p>
      ))}
      {typing ? (
        <MeasuredFigureForm
          today={today}
          onUse={(figure) => {
            setTyping(false);
            setNotes([]);
            setError(null);
            api.type(figure);
          }}
        />
      ) : null}
    </div>
  );
}
