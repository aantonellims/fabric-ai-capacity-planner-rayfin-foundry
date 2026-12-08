import { ChevronDown, ChevronRight } from 'lucide-react';
import { clsx } from 'clsx';
import {
  useId,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

import { InfoTip } from '@/components/Explain';
import type { Explanation } from '@/lib/explain/types';

// ---------------------------------------------------------------------------
// Button
// ---------------------------------------------------------------------------

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive';
type ButtonSize = 'sm' | 'md';

const buttonBase =
  'inline-flex shrink-0 items-center justify-center gap-200 rounded-lg font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const buttonVariants: Record<ButtonVariant, string> = {
  primary: 'bg-primary text-primary-foreground hover:bg-primary/90',
  secondary: 'border border-input bg-card text-card-foreground hover:bg-hover',
  ghost: 'text-muted-foreground hover:bg-hover hover:text-foreground',
  destructive: 'text-destructive hover:bg-destructive/10',
};
const buttonSizes: Record<ButtonSize, string> = {
  sm: 'h-8 px-200 text-200',
  md: 'h-9 px-300 text-300',
};

export function Button({
  variant = 'secondary',
  size = 'md',
  className,
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  return (
    <button
      type={type}
      className={clsx(buttonBase, buttonVariants[variant], buttonSizes[size], className)}
      {...props}
    />
  );
}

// ---------------------------------------------------------------------------
// Surfaces
// ---------------------------------------------------------------------------

export function Card({
  title,
  description,
  actions,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section
      id={id}
      className={clsx('rounded-xl border border-border bg-card text-card-foreground', className)}
    >
      {title || actions ? (
        <header className="flex flex-wrap items-start justify-between gap-300 border-b border-border px-400 py-300">
          <div className="min-w-0">
            {title ? (
              <h2 className="font-heading text-400 leading-400 font-semibold">{title}</h2>
            ) : null}
            {description ? (
              <p className="mt-100 text-200 leading-200 text-muted-foreground">{description}</p>
            ) : null}
          </div>
          {actions ? <div className="flex items-center gap-200">{actions}</div> : null}
        </header>
      ) : null}
      <div className="p-400">{children}</div>
    </section>
  );
}

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

const badgeTones: Record<Tone, string> = {
  neutral: 'bg-muted text-muted-foreground',
  success: 'bg-success/15 text-success',
  warning: 'bg-warning/15 text-warning',
  danger: 'bg-destructive/15 text-destructive',
  info: 'bg-accent text-accent-foreground',
};

export function Badge({
  tone = 'neutral',
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-100 rounded-md px-200 py-100 text-200 leading-200 font-medium whitespace-nowrap',
        badgeTones[tone],
        className
      )}
    >
      {children}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Form controls
// ---------------------------------------------------------------------------

const controlClass =
  'h-9 w-full rounded-lg border border-input bg-card px-300 text-300 text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground aria-invalid:border-destructive';

export function Field({
  label,
  hint,
  htmlFor,
  children,
  className,
  info,
}: {
  label: ReactNode;
  hint?: ReactNode;
  htmlFor: string;
  children: ReactNode;
  className?: string;
  /** Where the figure comes from and how it is worked out, in an “i” beside the label. */
  info?: Explanation;
}) {
  return (
    <div className={clsx('flex min-w-0 flex-col gap-100', className)}>
      <div className="flex items-center gap-100">
        <label htmlFor={htmlFor} className="text-200 leading-200 font-medium text-foreground">
          {label}
        </label>
        {info ? <InfoTip tip={info} /> : null}
      </div>
      {children}
      {hint ? (
        <p data-explains={info ? '' : undefined} className="text-200 leading-200 text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function NumberField({
  label,
  hint,
  value,
  onChange,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
  unit,
  integer = false,
  disabled = false,
  blankWhenZero = false,
  placeholder,
  className,
  info,
}: {
  label: ReactNode;
  hint?: ReactNode;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  unit?: string;
  integer?: boolean;
  disabled?: boolean;
  /** Shows nothing instead of 0, so a number the admin has not given yet does not look like one. Clearing the field sets 0. */
  blankWhenZero?: boolean;
  placeholder?: string;
  className?: string;
  info?: Explanation;
}) {
  const id = useId();
  // While typing, show what was typed; once focus leaves, show the stored value again.
  const [draft, setDraft] = useState<string | null>(null);

  const commit = (text: string) => {
    setDraft(text);
    if (blankWhenZero && text.trim() === '') {
      onChange(0);
      return;
    }
    const parsed = Number(text.replace(',', '.'));
    if (text.trim() === '' || !Number.isFinite(parsed)) return;
    const clamped = Math.min(Math.max(integer ? Math.round(parsed) : parsed, min), max);
    onChange(clamped);
  };

  return (
    <Field label={label} hint={hint} htmlFor={id} className={className} info={info}>
      <div className="relative">
        <input
          id={id}
          type="text"
          inputMode={integer ? 'numeric' : 'decimal'}
          className={clsx(controlClass, 'tabular', unit && 'pr-700')}
          value={draft ?? (blankWhenZero && value === 0 ? '' : String(Number(value.toFixed(4))))}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(event) => commit(event.target.value)}
          onBlur={() => setDraft(null)}
        />
        {unit ? (
          <span className="pointer-events-none absolute inset-y-0 right-300 flex items-center text-200 text-muted-foreground">
            {unit}
          </span>
        ) : null}
      </div>
    </Field>
  );
}

export function TextField({
  label,
  value,
  onChange,
  hint,
  maxLength = 60,
  className,
}: {
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  hint?: ReactNode;
  maxLength?: number;
  className?: string;
}) {
  const id = useId();
  return (
    <Field label={label} hint={hint} htmlFor={id} className={className}>
      <input
        id={id}
        type="text"
        maxLength={maxLength}
        className={controlClass}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

/** A day, as `YYYY-MM-DD`: the empty string when none is chosen. `max` is the last day that can be chosen. */
export function DateField({
  label,
  hint,
  value,
  onChange,
  max,
  className,
  info,
}: {
  label: ReactNode;
  hint?: ReactNode;
  value: string;
  onChange: (value: string) => void;
  max?: string;
  className?: string;
  info?: Explanation;
}) {
  const id = useId();
  return (
    <Field label={label} hint={hint} htmlFor={id} className={className} info={info}>
      <input id={id} type="date" className={controlClass} value={value} max={max} onChange={(event) => onChange(event.target.value)} />
    </Field>
  );
}

export function SelectField<T extends string | number>({
  label,
  hint,
  value,
  onChange,
  options,
  disabled,
  className,
  info,
}: {
  label: ReactNode;
  hint?: ReactNode;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string }[];
  disabled?: boolean;
  className?: string;
  info?: Explanation;
}) {
  const id = useId();
  return (
    <Field label={label} hint={hint} htmlFor={id} className={className} info={info}>
      <div className="relative">
        <select
          id={id}
          className={clsx(controlClass, 'appearance-none pr-700')}
          value={String(value)}
          disabled={disabled}
          onChange={(event) => {
            const picked = options.find((o) => String(o.value) === event.target.value);
            if (picked) onChange(picked.value);
          }}
        >
          {options.map((option) => (
            <option key={String(option.value)} value={String(option.value)}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronDown
          aria-hidden="true"
          className="icon-size-200 pointer-events-none absolute top-1/2 right-300 -translate-y-1/2 text-muted-foreground"
        />
      </div>
    </Field>
  );
}

export function Segmented<T extends string>({
  legend,
  hideLegend = false,
  value,
  onChange,
  options,
  className,
  info,
}: {
  legend: string;
  hideLegend?: boolean;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string }[];
  className?: string;
  /** Where the figures of the options come from, in an “i” beside the legend. Not with a hidden legend. */
  info?: Explanation;
}) {
  const name = useId();
  const legendId = useId();
  // Four or more options read better as a grid than as a wrapped row.
  const grid = options.length > 3;
  return (
    // The group is named by the legend's words alone, not by the explanation beside them.
    <fieldset className={clsx('min-w-0', className)} aria-labelledby={info && !hideLegend ? legendId : undefined} data-explains={info && !hideLegend ? '' : undefined}>
      <legend
        className={clsx(
          'text-200 leading-200 font-medium text-foreground',
          hideLegend ? 'sr-only' : 'mb-100'
        )}
      >
        <span id={legendId}>{legend}</span>
        {info && !hideLegend ? (
          <>
            {' '}
            <InfoTip tip={info} />
          </>
        ) : null}
      </legend>
      <div
        className={clsx(
          'max-w-full rounded-lg border border-input bg-muted p-100',
          grid ? 'grid grid-cols-2 gap-100' : 'inline-flex flex-wrap'
        )}
      >
        {options.map((option, index) => (
          <label
            key={option.value}
            className={clsx(
              'cursor-pointer',
              grid && options.length % 2 === 1 && index === options.length - 1 && 'col-span-2'
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
              className="peer sr-only"
            />
            <span className="block rounded-md px-300 py-100 text-center text-200 leading-300 font-medium text-muted-foreground transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:outline-2 peer-focus-visible:outline-offset-1 peer-focus-visible:outline-ring hover:text-foreground">
              {option.label}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * A choice among a few options laid out as rows: each has a name, a figure and a line saying what it is, so
 * figures that differ can be told apart without a legend. The radios are named by the name and the figure; the
 * line describes them.
 */
export function RadioList<T extends string>({
  legend,
  value,
  onChange,
  options,
  className,
  info,
}: {
  legend: string;
  /** The chosen option, or null when none is. */
  value: T | null;
  onChange: (value: T) => void;
  options: { value: T; label: string; figure: string; description: string }[];
  className?: string;
  /** Where the figures of the options come from, in an “i” beside the legend. */
  info?: Explanation;
}) {
  const name = useId();
  const legendId = useId();
  return (
    <fieldset className={clsx('min-w-0', className)} aria-labelledby={info ? legendId : undefined} data-explains={info ? '' : undefined}>
      <legend className="mb-100 text-200 leading-200 font-medium text-foreground">
        <span id={legendId}>{legend}</span>
        {info ? (
          <>
            {' '}
            <InfoTip tip={info} />
          </>
        ) : null}
      </legend>
      <div className="flex flex-col gap-100">
        {options.map((option) => {
          const labelId = `${name}-${option.value}-label`;
          const figureId = `${name}-${option.value}-figure`;
          const descriptionId = `${name}-${option.value}-description`;
          return (
            <label
              key={option.value}
              className="flex cursor-pointer items-start gap-200 rounded-lg border border-input p-200 transition-colors hover:bg-hover has-checked:border-primary has-checked:bg-accent"
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={option.value === value}
                onChange={() => onChange(option.value)}
                aria-labelledby={`${labelId} ${figureId}`}
                aria-describedby={descriptionId}
                className="icon-size-200 mt-100 shrink-0 accent-primary"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex flex-wrap items-baseline justify-between gap-x-300">
                  <span id={labelId} className="text-300 leading-300 font-medium text-foreground">
                    {option.label}
                  </span>
                  <span id={figureId} className="tabular text-300 leading-300 font-medium text-foreground">
                    {option.figure}
                  </span>
                </span>
                <span id={descriptionId} className="text-200 leading-300 text-muted-foreground">
                  {option.description}
                </span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function Checkbox({
  label,
  hint,
  checked,
  onChange,
  disabled,
  info,
}: {
  label: ReactNode;
  hint?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  info?: Explanation;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-200">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="icon-size-200 mt-100 shrink-0 accent-primary disabled:opacity-50"
      />
      <label htmlFor={id} className="min-w-0 text-200 leading-300 text-foreground">
        {label}
        {hint ? <span className="block text-muted-foreground">{hint}</span> : null}
      </label>
      {info ? <InfoTip tip={info} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Disclosure and tabs
// ---------------------------------------------------------------------------

export function Collapsible({
  id,
  title,
  summary,
  defaultOpen = false,
  children,
}: {
  /** Lets the page open the section and move the keyboard to it. */
  id?: string;
  title: ReactNode;
  summary?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <details id={id} open={defaultOpen} className="group rounded-lg border border-border bg-card">
      <summary className="flex cursor-pointer list-none items-start gap-200 rounded-lg px-300 py-200 text-300 font-medium hover:bg-hover [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="icon-size-200 mt-100 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
        />
        <span className="min-w-0 flex-1">
          <span className="block">{title}</span>
          {summary ? (
            // The summary restates what the fields inside say, and each of them explains itself.
            <span data-explains="" className="block text-200 leading-300 font-normal text-muted-foreground">
              {summary}
            </span>
          ) : null}
        </span>
      </summary>
      <div className="border-t border-border p-300">{children}</div>
    </details>
  );
}

export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    onChange(tabs[next].value);
    document.getElementById(`tab-${tabs[next].value}`)?.focus();
  };

  return (
    <div role="tablist" aria-label={label} className="flex gap-100">
      {tabs.map((tab, index) => {
        const selected = tab.value === value;
        return (
          <button
            key={tab.value}
            id={`tab-${tab.value}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={`panel-${tab.value}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.value)}
            onKeyDown={(event) => move(event, index)}
            className={clsx(
              'relative h-10 px-400 text-300 font-medium transition-colors',
              selected
                ? 'text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-100-nudge after:bg-primary'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({
  value,
  active,
  children,
}: {
  value: string;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={`panel-${value}`}
      aria-labelledby={`tab-${value}`}
      hidden={!active}
      tabIndex={-1}
    >
      {active ? children : null}
    </div>
  );
}
