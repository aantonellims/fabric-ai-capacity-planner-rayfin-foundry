import { fetchEventsConnection, measureClockOffsetMs, type EventsConnection } from './events-source';

let known: Exclude<EventsConnection, { kind: 'unavailable' }> | null = null;
let asking: Promise<EventsConnection> | null = null;
let offset: Promise<number | null> | null = null;

/**
 * How far this browser's clock is ahead of Azure's (milliseconds, negative when behind), measured once per page load against the
 * app's own backend: the capacity timestamps what it ran with Azure's clock, the app timestamps its queries with the browser's.
 * Null when it could not be measured; that is not remembered, so the next ask measures again.
 */
export function getClockOffsetMs(): Promise<number | null> {
  offset ??= measureClockOffsetMs().then((result) => {
    if (result === null) offset = null;
    return result;
  });
  return offset;
}

/**
 * Whether the app is connected to a Capacity Events accelerator: the answer remembered, or the one being asked for, or
 * a new ask. It asks once per page load, since the answer does not depend on the model; a failure to ask ('unavailable')
 * is not remembered, so the next one asks again.
 */
export function getEventsConnection(): Promise<EventsConnection> {
  if (known) return Promise.resolve(known);
  asking ??= fetchEventsConnection().then((result) => {
    if (result.kind !== 'unavailable') known = result;
    asking = null;
    return result;
  });
  return asking;
}

/** The answer already known, or null while it is not. */
export const knownEventsConnection = (): EventsConnection | null => known;

/** For tests: forget what was asked, so the next one asks again. */
export function forgetEventsConnection(): void {
  known = null;
  asking = null;
  offset = null;
}
