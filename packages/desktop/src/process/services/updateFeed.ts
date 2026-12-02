/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdnGenericProvider } from './cdnGenericProvider';
import type { CdnGenericProviderConfiguration } from './cdnGenericProvider';

export const CDN_UPDATE_BASE_URL = 'https://ethantoken.top/downloads/releases';
export const CDN_BACKUP_UPDATE_BASE_URL = 'https://cf.ethantoken.top/downloads/releases';

export type CdnFeedOptions = CdnGenericProviderConfiguration & {
  updateProvider: typeof CdnGenericProvider;
};

export function buildCdnFeedOptions(baseUrl: string = CDN_UPDATE_BASE_URL): CdnFeedOptions {
  return {
    provider: 'custom',
    url: baseUrl,
    updateProvider: CdnGenericProvider,
  };
}
