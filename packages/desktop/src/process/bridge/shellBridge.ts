/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ipcBridge } from '@/common';

/**
 * Normalize raw paths (including `file://` URIs, forward slashes, or Windows
 * verbatim `\\?\` prefixes) into an OS-native path suitable for Electron `shell`.
 */
export function normalizeNativeFilePath(rawPath: string): string {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) {
    return '';
  }

  let candidate = trimmed;
  if (/^file:\/\//i.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      candidate = candidate.replace(/^file:\/+/i, '');
    }
  }

  if (process.platform === 'win32') {
    if (candidate.startsWith('\\\\?\\UNC\\')) {
      candidate = `\\\\${candidate.slice(8)}`;
    } else if (candidate.startsWith('\\\\?\\')) {
      candidate = candidate.slice(4);
    }
  }

  return path.resolve(candidate);
}

export function initShellBridge(): void {
  ipcBridge.shell.showItemInFolder.provider(async (rawPath) => {
    const normalized = normalizeNativeFilePath(rawPath);
    if (!normalized) {
      throw new Error('File path is required');
    }

    if (fs.existsSync(normalized)) {
      if (fs.statSync(normalized).isDirectory()) {
        const errMsg = await shell.openPath(normalized);
        if (errMsg) {
          throw new Error(errMsg);
        }
        return;
      }
      // Native OS reveal selects/highlights the exact file row in Explorer/Finder.
      shell.showItemInFolder(normalized);
      return;
    }

    const parentDir = path.dirname(normalized);
    if (parentDir && fs.existsSync(parentDir)) {
      const errMsg = await shell.openPath(parentDir);
      if (errMsg) {
        throw new Error(errMsg);
      }
      return;
    }

    throw new Error('File or directory not found');
  });

  ipcBridge.shell.openFile.provider(async (rawPath) => {
    const normalized = normalizeNativeFilePath(rawPath);
    if (!normalized) {
      throw new Error('File path is required');
    }
    if (!fs.existsSync(normalized)) {
      throw new Error('File not found');
    }

    const errMsg = await shell.openPath(normalized);
    if (errMsg) {
      throw new Error(errMsg);
    }
  });
}
