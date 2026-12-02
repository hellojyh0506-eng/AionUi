/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

let directSessionPromise: Promise<typeof fetch | null> | null = null;

function isElectronRuntime(): boolean {
  return Boolean(process.versions && typeof process.versions.electron === 'string' && process.versions.electron.length > 0);
}

/**
 * Unwraps nested Error/undici `cause` chains so callers see actionable
 * network codes (`ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `CERT_*`) instead of
 * an opaque `"fetch failed"`.
 */
export function formatNetworkErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  let depth = 0;

  while (cur instanceof Error && !seen.has(cur) && depth < 4) {
    seen.add(cur);
    const code = (cur as Error & { code?: unknown }).code;
    const msg = cur.message?.trim();
    if (typeof code === 'string' && code.trim()) {
      parts.push(msg && !msg.includes(code) ? `${code}: ${msg}` : msg || code);
    } else if (msg) {
      parts.push(msg);
    }
    cur = (cur as Error & { cause?: unknown }).cause;
    depth += 1;
  }

  const deduped: string[] = [];
  for (const part of parts) {
    if (!deduped.some((existing) => existing === part || existing.includes(part))) {
      deduped.push(part);
    }
  }
  return deduped.join(' — ') || err.message || 'Network request failed';
}

async function getDirectElectronFetch(): Promise<typeof fetch | null> {
  if (!isElectronRuntime()) return null;
  if (!directSessionPromise) {
    directSessionPromise = (async (): Promise<typeof fetch | null> => {
      try {
        const electron = await import('electron');
        if (!electron?.app?.isReady?.() || !electron?.session?.fromPartition) {
          return null;
        }
        const ses = electron.session.fromPartition('ethantoken-direct-net', { cache: false });
        if (!ses || typeof ses.fetch !== 'function') {
          return null;
        }
        if (typeof ses.setProxy === 'function') {
          await ses.setProxy({ mode: 'direct' });
        }
        return ((input: RequestInfo | URL, init?: RequestInit) => ses.fetch(input as string, init as never)) as typeof fetch;
      } catch {
        return null;
      }
    })().then((resolved) => {
      // Allow re-attempting once Electron `app.isReady()` transitions to true.
      if (!resolved) {
        directSessionPromise = null;
      }
      return resolved;
    });
  }
  return directSessionPromise;
}

async function getSystemProxyElectronFetch(): Promise<typeof fetch | null> {
  if (!isElectronRuntime()) return null;
  try {
    const electron = await import('electron');
    if (electron?.app?.isReady?.() && electron?.net && typeof electron.net.fetch === 'function') {
      return ((input: RequestInfo | URL, init?: RequestInit) =>
        electron.net.fetch(input as string, init as never)) as typeof fetch;
    }
  } catch {
    // ignore outside ready Electron main process
  }
  return null;
}

export interface ResilientFetchOptions {
  preferDirect?: boolean;
  timeoutMs?: number;
  fetchOverride?: typeof fetch;
}

function linkAbortSignals(
  externalSignal: AbortSignal | null | undefined,
  timeoutMs: number | undefined
): { signal: AbortSignal | undefined; isTimedOut: () => boolean; cleanup: () => void } {
  if (!externalSignal && (!timeoutMs || timeoutMs <= 0)) {
    return { signal: undefined, isTimedOut: () => false, cleanup: () => undefined };
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.name = 'AbortError';
      controller.abort(err);
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

/**
 * Resilient fetch across direct Chromium stack (bypassing broken VPN/system proxies),
 * Node/undici global fetch, and Electron `net.fetch` (honoring system proxies/PAC).
 *
 * Only retries on transport-level network errors (never on HTTP responses like 401/404/500,
 * and never when the caller explicitly aborted the external AbortSignal).
 */
export async function resilientFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: ResilientFetchOptions = {}
): Promise<Response> {
  const { preferDirect = false, timeoutMs, fetchOverride } = options;

  if (init?.signal?.aborted) {
    throw init.signal.reason instanceof Error ? init.signal.reason : new Error('Aborted');
  }

  if (fetchOverride) {
    const linked = linkAbortSignals(init?.signal, timeoutMs);
    try {
      return await fetchOverride(input, { ...init, ...(linked.signal ? { signal: linked.signal } : {}) });
    } finally {
      linked.cleanup();
    }
  }

  const candidates: Array<typeof fetch> = [];
  if (isElectronRuntime()) {
    const [directFetch, systemProxyFetch] = await Promise.all([
      getDirectElectronFetch(),
      getSystemProxyElectronFetch(),
    ]);
    const ordered = preferDirect
      ? [directFetch, fetch, systemProxyFetch]
      : [systemProxyFetch, fetch, directFetch];
    for (const impl of ordered) {
      if (impl && !candidates.includes(impl)) {
        candidates.push(impl);
      }
    }
  } else {
    candidates.push(fetch);
  }

  let lastError: unknown;
  for (let i = 0; i < candidates.length; i += 1) {
    if (init?.signal?.aborted) {
      throw init.signal.reason instanceof Error ? init.signal.reason : new Error('Aborted');
    }

    const impl = candidates[i];
    const linked = linkAbortSignals(init?.signal, timeoutMs);
    try {
      return await impl(input, {
        ...init,
        ...(linked.signal ? { signal: linked.signal } : {}),
      });
    } catch (err) {
      lastError = err;
      if (init?.signal?.aborted) {
        throw err;
      }
      const isLast = i === candidates.length - 1;
      if (isLast) {
        if (linked.isTimedOut() && err instanceof Error && err.name !== 'AbortError') {
          const timeoutErr = new Error(formatNetworkErrorMessage(err), { cause: err });
          timeoutErr.name = 'AbortError';
          throw timeoutErr;
        }
        throw err;
      }
    } finally {
      linked.cleanup();
    }
  }

  throw lastError instanceof Error ? lastError : new Error(formatNetworkErrorMessage(lastError));
}

/**
 * Returns a standard `fetch`-compatible function backed by `resilientFetch`
 * so services accepting `fetchImpl` automatically gain VPN/proxy resilience.
 */
export function createProxyAwareFetch(preferDirect = false): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    resilientFetch(input, init, { preferDirect })) as typeof fetch;
}
