/** The browser's current offset from UTC in hours, in quarter hours: the clock the admin's hours of the day follow. */
export function browserOffsetHours(): number {
  const hours = -new Date().getTimezoneOffset() / 60;
  return Math.min(Math.max(Math.round(hours * 4) / 4, -12), 14) + 0;
}

/** "UTC", "UTC+2" or "UTC-5:30". */
export function formatOffset(hours: number): string {
  if (hours === 0) return 'UTC';
  const minutes = Math.round(Math.abs(hours) * 60);
  const clock = minutes % 60 === 0 ? String(minutes / 60) : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
  return `UTC${hours < 0 ? '-' : '+'}${clock}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A moment as a day, on the clock `offsetHours` ahead of UTC. */
export function formatLocalDay(ms: number, offsetHours: number): string {
  const date = new Date(ms + offsetHours * 3_600_000);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** A moment as a day and a time, on the clock `offsetHours` ahead of UTC. */
export function formatLocalTime(ms: number, offsetHours: number): string {
  const date = new Date(ms + offsetHours * 3_600_000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${formatLocalDay(ms, offsetHours)}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}
