/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IProvider } from '@/common/config/storage';
import { useGuidModelSelection } from '@/renderer/pages/guid/hooks/useGuidModelSelection';
import {
  clearPersistedGuidModelSelectionForTest,
  findProviderModelMatch,
  persistAcpModel,
  persistAionrsModel,
  readPersistedAcpModel,
  readPersistedAionrsModel,
} from '@/renderer/pages/guid/utils/persistedModelSelection';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const providersFixture: IProvider[] = [
  {
    id: 'ethantoken',
    name: 'EthanToken',
    platform: 'openai',
    base_url: 'https://ethantoken.top/v1',
    api_key: 'sk-test',
    use_model: 'deepseek-official',
    models: ['deepseek-official', 'gpt-6.2-sol', 'claude-sonnet-5-5'],
    enabled: true,
  },
];

vi.mock('@/renderer/hooks/agent/useGoogleAuthModels', () => ({
  useGoogleAuthModels: () => ({ isGoogleAuth: false }),
}));

vi.mock('@/renderer/hooks/agent/useModelProviderList', () => ({
  useProvidersQuery: () => ({ data: providersFixture }),
}));

describe('persistedModelSelection and useGuidModelSelection', () => {
  beforeEach(() => {
    clearPersistedGuidModelSelectionForTest();
  });

  it('persists user-selected model across unmount/remount (e.g. opening Settings and returning to New Conversation)', async () => {
    const firstMount = renderHook(() => useGuidModelSelection('aionrs'));

    await waitFor(() => {
      expect(firstMount.result.current.current_model?.use_model).toBe('deepseek-official');
    });

    await act(async () => {
      await firstMount.result.current.setCurrentModel({
        ...providersFixture[0],
        use_model: 'gpt-6.2-sol',
      });
    });

    expect(firstMount.result.current.current_model?.use_model).toBe('gpt-6.2-sol');
    firstMount.unmount();

    const secondMount = renderHook(() => useGuidModelSelection('aionrs'));
    await waitFor(() => {
      expect(secondMount.result.current.current_model?.use_model).toBe('gpt-6.2-sol');
    });
  });

  it('prefers assistant-scoped model and falls back to global lastAionrsModel for new assistants', () => {
    persistAionrsModel({ providerId: 'ethantoken', modelName: 'gpt-6.2-sol' }, 'assistant-a');

    expect(readPersistedAionrsModel('assistant-a')).toEqual({
      providerId: 'ethantoken',
      modelName: 'gpt-6.2-sol',
    });
    expect(readPersistedAionrsModel('assistant-b')).toEqual({
      providerId: 'ethantoken',
      modelName: 'gpt-6.2-sol',
    });

    const matched = findProviderModelMatch(providersFixture, readPersistedAionrsModel('assistant-b'));
    expect(matched?.use_model).toBe('gpt-6.2-sol');
  });

  it('stores and clears per-assistant ACP model selections cleanly', () => {
    persistAcpModel('codex-assistant', 'gpt-6.2-sol');
    expect(readPersistedAcpModel('codex-assistant')).toBe('gpt-6.2-sol');

    persistAcpModel('codex-assistant', null);
    expect(readPersistedAcpModel('codex-assistant')).toBeNull();
  });
});
