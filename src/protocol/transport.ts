/**
 * Host HTTP transport for the plugin: 3-arg fetch (endpoint, url, init),
 * proxy mode handling, nested network-error inspection, and direct-connection
 * fallback for requests that failed before reaching the upstream gateway.
 */

export type FetchImpl = (endpoint: string, url: string, init: RequestInit) => Promise<Response>;

/** Concatenate code/message/name across the error and its `.cause` chain. */
export function networkErrorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== undefined && current !== null && !seen.has(current);
    depth += 1
  ) {
    seen.add(current);
    if (typeof current === 'string') {
      parts.push(current);
      break;
    }
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      if (typeof rec.code === 'string' || typeof rec.code === 'number') {
        parts.push(String(rec.code));
      }
      if (typeof rec.message === 'string') parts.push(rec.message);
      if (typeof rec.name === 'string') parts.push(rec.name);
      current = rec.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(' ');
}

/** True when a request's socket was reset/closed before a usable reply. */
export function isNetworkReset(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || (error as any).code === 20) return false;
  const text = networkErrorText(error);
  return /socket connection was closed|ECONNRESET|ECONNREFUSED|UND_ERR|fetch failed|EPIPE|ETIMEDOUT|TLS|handshake/i.test(
    text,
  );
}

/**
 * True for connection-establishment failures where the request never reached
 * the upstream (safe to retry a non-idempotent POST once on a direct link).
 */
export function isPresendNetworkError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false;
  return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/i.test(
    networkErrorText(error),
  );
}

/**
 * Build the transport for this plugin instance.
 * - `options.proxy === 'direct'`: always bypass the host HTTP(S)_PROXY.
 * - `options.proxy === 'proxy'`: always use it.
 * - default: use it, but fall back to a direct connection once when the proxy
 *   drops an idempotent GET before the reply (domestic gateways behind a
 *   foreign proxy commonly trip this), or when a POST fails during connect
 *   before anything was sent.
 */
export function makeFetch(options: any): FetchImpl {
  const directFetch = (url: string, init: RequestInit) =>
    fetch(url, { ...(init as any), proxy: '' } as any);
  const normalFetch = (url: string, init: RequestInit) => fetch(url, init);
  const mode = options?.proxy;
  if (mode === 'direct' || mode === 'off') {
    return (_endpoint, url, init) => directFetch(url, init);
  }
  if (mode === 'proxy' || mode === 'on') {
    return (_endpoint, url, init) => normalFetch(url, init);
  }
  return async (_endpoint, url, init) => {
    try {
      return await normalFetch(url, init);
    } catch (error) {
      const method = String(init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && isNetworkReset(error)) return directFetch(url, init);
      if (method === 'POST' && isPresendNetworkError(error)) return directFetch(url, init);
      throw error;
    }
  };
}

/**
 * Adapter for protocol modules whose `fetchImpl` follows the standard
 * `fetch(input, init)` signature; routes them through the 3-arg transport
 * (proxy options + direct fallback) instead of passing the init object as URL.
 */
export function asWebFetch(fetchImpl: FetchImpl): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let endpoint = '';
    try {
      endpoint = new URL(url).origin;
    } catch {
      /* keep empty endpoint for malformed URLs */
    }
    return fetchImpl(endpoint, url, init ?? {});
  }) as typeof fetch;
}
