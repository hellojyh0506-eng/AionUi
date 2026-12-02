/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { formatNetworkErrorMessage, resilientFetch } from '@/process/services/resilientFetch';

describe('resilientFetch & formatNetworkErrorMessage', () => {
  it('unwraps nested undici cause chains instead of returning bare "fetch failed"', () => {
    const inner = Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), {
      code: 'ECONNRESET',
    });
    const outer = new TypeError('fetch failed', { cause: inner });

    const formatted = formatNetworkErrorMessage(outer);
    expect(formatted).toContain('fetch failed');
    expect(formatted).toContain('ECONNRESET');
    expect(formatted).toContain('TLS connection');
  });

  it('respects external AbortSignal and timeout bounds via fetchOverride', async () => {
    const slowFetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    await expect(
      resilientFetch('https://example.com/test', undefined, {
        timeoutMs: 25,
        fetchOverride: slowFetch as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    const externalController = new AbortController();
    externalController.abort(new Error('user cancelled'));
    await expect(
      resilientFetch(
        'https://example.com/test',
        { signal: externalController.signal },
        { fetchOverride: slowFetch as unknown as typeof fetch }
      )
    ).rejects.toThrow('user cancelled');
  });
});
