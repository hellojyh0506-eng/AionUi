/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  electronShowItemInFolderMock,
  electronOpenPathMock,
  existsSyncMock,
  statSyncMock,
  registeredProviders,
} = vi.hoisted(() => ({
  electronShowItemInFolderMock: vi.fn(),
  electronOpenPathMock: vi.fn().mockResolvedValue(''),
  existsSyncMock: vi.fn(() => true),
  statSyncMock: vi.fn(() => ({ isDirectory: () => false })),
  registeredProviders: new Map<string, (rawPath: string) => Promise<void>>(),
}));

vi.mock('electron', () => ({
  shell: {
    showItemInFolder: electronShowItemInFolderMock,
    openPath: electronOpenPathMock,
  },
}));

vi.mock('node:fs', () => ({
  default: {
    existsSync: existsSyncMock,
    statSync: statSyncMock,
  },
  existsSync: existsSyncMock,
  statSync: statSyncMock,
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    shell: {
      showItemInFolder: {
        provider: (fn: (rawPath: string) => Promise<void>) => {
          registeredProviders.set('showItemInFolder', fn);
        },
      },
      openFile: {
        provider: (fn: (rawPath: string) => Promise<void>) => {
          registeredProviders.set('openFile', fn);
        },
      },
    },
  },
}));

import { initShellBridge, normalizeNativeFilePath } from '@/process/bridge/shellBridge';

describe('shellBridge', () => {
  beforeEach(() => {
    registeredProviders.clear();
    electronShowItemInFolderMock.mockClear();
    electronOpenPathMock.mockReset().mockResolvedValue('');
    existsSyncMock.mockReset().mockReturnValue(true);
    statSyncMock.mockReset().mockReturnValue({ isDirectory: () => false });
  });

  it('normalizes forward-slash, file:// URI, and verbatim \\\\?\\ paths cleanly', () => {
    const resolvedSample = path.resolve('C:/Users/test/a b.md');
    expect(normalizeNativeFilePath('C:/Users/test/a b.md')).toBe(resolvedSample);
    expect(normalizeNativeFilePath('file:///C:/Users/test/a%20b.md')).toBe(path.resolve('C:\\Users\\test\\a b.md'));
    if (process.platform === 'win32') {
      expect(normalizeNativeFilePath('\\\\?\\D:\\dir\\file.txt')).toBe('D:\\dir\\file.txt');
    }
    expect(normalizeNativeFilePath('   ')).toBe('');
  });

  it('calls Electron shell.showItemInFolder with normalized path for files so Explorer selects the file row', async () => {
    initShellBridge();
    const handler = registeredProviders.get('showItemInFolder');
    expect(handler).toBeTypeOf('function');

    const inputPath = 'D:/Temp/skill-dir/memory-extraction-prompt.md';
    await handler!(inputPath);

    expect(electronShowItemInFolderMock).toHaveBeenCalledTimes(1);
    expect(electronShowItemInFolderMock).toHaveBeenCalledWith(path.resolve(inputPath));
    expect(electronOpenPathMock).not.toHaveBeenCalled();
  });

  it('calls Electron shell.openPath when target is a directory', async () => {
    initShellBridge();
    const handler = registeredProviders.get('showItemInFolder');
    statSyncMock.mockReturnValue({ isDirectory: () => true });

    const dirPath = 'D:/Temp/skill-dir';
    await handler!(dirPath);

    expect(electronOpenPathMock).toHaveBeenCalledTimes(1);
    expect(electronOpenPathMock).toHaveBeenCalledWith(path.resolve(dirPath));
    expect(electronShowItemInFolderMock).not.toHaveBeenCalled();
  });

  it('opens files via Electron shell.openPath on openFile', async () => {
    initShellBridge();
    const handler = registeredProviders.get('openFile');
    expect(handler).toBeTypeOf('function');

    const filePath = 'D:/Temp/resume.pdf';
    await handler!(filePath);

    expect(electronOpenPathMock).toHaveBeenCalledTimes(1);
    expect(electronOpenPathMock).toHaveBeenCalledWith(path.resolve(filePath));
  });
});
