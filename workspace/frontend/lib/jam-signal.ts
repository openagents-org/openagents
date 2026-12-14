import { getApiBaseUrl } from '@/lib/api-base';

/**
 * The few things a Jam page tells the server so the product team can see whether jams get
 * shared: a name from a fixed list, no content. Jam pages load no analytics script (their
 * addresses carry credentials), so the server counts these itself.
 */
export type JamSignal = 'guest_link_copied';

type Context = { network: string; headers: Record<string, string> } | { token: string; headers: Record<string, string> };

let context: Context | null = null;

/** The jam this page shows, as its last successful load named it. */
export function rememberJamForSignals(next: Context | null): void {
  context = next;
}

/** Fire and forget: a failed signal is never shown and never retried. */
export function jamSignal(name: JamSignal, fetchImpl: typeof fetch = fetch): void {
  if (!context) return;
  const { headers, ...jam } = context;
  try {
    void fetchImpl(`${getApiBaseUrl()}/v1/jam/signal`, {
      method: 'POST', credentials: 'omit', keepalive: true,
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ...jam }),
    }).catch(() => {});
  } catch { /* measuring never breaks the page */ }
}
