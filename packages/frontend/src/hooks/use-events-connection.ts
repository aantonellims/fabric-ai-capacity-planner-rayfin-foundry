import { useEffect, useState } from 'react';

import { getEventsConnection, knownEventsConnection } from '@/lib/flow/events-connection';
import type { EventsConnection } from '@/lib/flow/events-source';

export { forgetEventsConnection } from '@/lib/flow/events-connection';

/**
 * Whether the app is connected to a Capacity Events accelerator, or 'checking' while it asks its backend. It asks once
 * per page load: the answer does not depend on the model. A failure to ask is not remembered, so the next reader asks again.
 */
export function useEventsConnection(): EventsConnection | 'checking' {
  const [connection, setConnection] = useState<EventsConnection | 'checking'>(knownEventsConnection() ?? 'checking');
  useEffect(() => {
    let live = true;
    void getEventsConnection().then((result) => {
      if (live) setConnection(result);
    });
    return () => {
      live = false;
    };
  }, []);
  return connection;
}
