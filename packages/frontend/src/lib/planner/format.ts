const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export function formatInt(value: number): string {
  return integer.format(Math.round(value));
}

export function formatCompact(value: number): string {
  return compact.format(value);
}

export function formatPct(value: number, digits = 0): string {
  const grouped = value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${grouped}%`;
}

export function formatPoints(value: number, digits = 0): string {
  const rounded = Number(value.toFixed(digits));
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(digits)} pts`;
}

/** Capacity units with precision that suits their size. */
export function formatCu(value: number): string {
  if (value >= 100) return formatInt(value);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

/** CU seconds of one query: a cheap model costs a few thousandths, so show enough digits not to read as zero. */
export function formatQueryCu(value: number): string {
  const digits = value < 0.01 ? 4 : value < 0.1 ? 3 : 2;
  return value.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 });
}

/** How far an average can be from what the queries cost on another run, in percent: a tenth below 10, whole above. */
export function formatPrecision(pct: number): string {
  return `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

export function formatMinutes(value: number): string {
  if (value < 1) return '<1 min';
  if (value < 120) return `${Math.round(value)} min`;
  return `${(value / 60).toFixed(1)} h`;
}

export function formatHour(hour: number): string {
  return `${String(Math.floor(hour)).padStart(2, '0')}:00`;
}
