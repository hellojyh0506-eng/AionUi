/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IProvider, TProviderWithModel } from '@/common/config/storage';

const STORAGE_KEY = 'ethantoken.guid.modelSelection.v1';

export type PersistedAionrsModel = {
  providerId: string;
  modelName: string;
};

type PersistedGuidModelStore = {
  lastAionrsModel?: PersistedAionrsModel;
  aionrsModelByAssistant?: Record<string, PersistedAionrsModel>;
  acpModelByAssistant?: Record<string, string>;
};

function readStore(): PersistedGuidModelStore {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed as PersistedGuidModelStore;
  } catch {
    return {};
  }
}

function writeStore(store: PersistedGuidModelStore): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota / privacy mode failures
  }
}

function isValidAionrsModel(value: unknown): value is PersistedAionrsModel {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.providerId === 'string' &&
    candidate.providerId.trim().length > 0 &&
    typeof candidate.modelName === 'string' &&
    candidate.modelName.trim().length > 0
  );
}

export function readPersistedAionrsModel(assistantId?: string | null): PersistedAionrsModel | null {
  const store = readStore();
  if (assistantId && store.aionrsModelByAssistant) {
    const scoped = store.aionrsModelByAssistant[assistantId];
    if (isValidAionrsModel(scoped)) {
      return scoped;
    }
  }
  if (isValidAionrsModel(store.lastAionrsModel)) {
    return store.lastAionrsModel;
  }
  return null;
}

export function persistAionrsModel(model: PersistedAionrsModel, assistantId?: string | null): void {
  if (!model.providerId || !model.modelName) return;
  const store = readStore();
  const next: PersistedGuidModelStore = {
    ...store,
    lastAionrsModel: { providerId: model.providerId, modelName: model.modelName },
  };
  if (assistantId) {
    next.aionrsModelByAssistant = {
      ...store.aionrsModelByAssistant,
      [assistantId]: { providerId: model.providerId, modelName: model.modelName },
    };
  }
  writeStore(next);
}

export function findProviderModelMatch(
  providers: IProvider[],
  target: PersistedAionrsModel | null
): TProviderWithModel | null {
  if (!target || !providers || providers.length === 0) return null;

  const enabledProviders = providers.filter((p) => p.enabled !== false && Array.isArray(p.models) && p.models.length > 0);
  const searchPools = enabledProviders.length > 0 ? [enabledProviders, providers] : [providers];

  for (const pool of searchPools) {
    const exact = pool.find((p) => p.id === target.providerId && p.models?.includes(target.modelName));
    if (exact) {
      return {
        ...(exact as unknown as TProviderWithModel),
        use_model: target.modelName,
      };
    }
  }

  for (const pool of searchPools) {
    const byModelName = pool.find((p) => p.models?.includes(target.modelName));
    if (byModelName) {
      return {
        ...(byModelName as unknown as TProviderWithModel),
        use_model: target.modelName,
      };
    }
  }

  return null;
}

export function readPersistedAcpModel(assistantId?: string | null): string | null {
  if (!assistantId) return null;
  const store = readStore();
  const value = store.acpModelByAssistant?.[assistantId];
  return typeof value === 'string' && value.trim() ? value : null;
}

export function persistAcpModel(assistantId: string, modelId: string | null): void {
  if (!assistantId) return;
  const store = readStore();
  const nextMap = { ...store.acpModelByAssistant };
  if (modelId && modelId.trim()) {
    nextMap[assistantId] = modelId;
  } else {
    delete nextMap[assistantId];
  }
  writeStore({
    ...store,
    acpModelByAssistant: nextMap,
  });
}

export function clearPersistedGuidModelSelectionForTest(): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
