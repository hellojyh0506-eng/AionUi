/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yauzl from 'yauzl';
import type { IMcpServer, IMcpServerTransport } from '@/common/config/storage';
import { getDataPath } from '@process/utils/utils';
import { CURATED_MCP_CATALOG, CURATED_SKILL_CATALOG } from './marketplaceCatalog';
import type {
  InstallMcpRequest,
  InstallMcpResult,
  InstallSkillRequest,
  InstallSkillResult,
  MarketplaceEnvField,
  MarketplaceMcpItem,
  MarketplaceSearchMcpResult,
  MarketplaceSearchSkillsResult,
  MarketplaceSkillItem,
  MarketplaceSyncResult,
  MarketplaceUpdateAllResult,
  MarketplaceUpdateCheckResult,
  MarketplaceUpdateItem,
  PluginDetailRequest,
  PluginDetailResult,
} from './types';

const REMOTE_TIMEOUT_MS = 8000;
const ZIPBALL_TIMEOUT_MS = 30000;
const MAX_SKILL_BYTES = 512 * 1024;
const SKILL_PACKAGE_VERSION = 2;
const MAX_SKILL_PACKAGE_FILES = 300;
const MAX_SKILL_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SKILL_PACKAGE_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_SKILL_ZIP_BYTES = 50 * 1024 * 1024;
const CACHE_TTL_MS = 6 * 3600 * 1000;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const NOISE_PACKAGE_SEGMENTS = new Set([
  '.git',
  '.github',
  'node_modules',
  '.DS_Store',
  'Thumbs.db',
  '.vscode',
  '.idea',
  '__MACOSX',
]);

interface McpRegistryPackage {
  registryType?: string;
  identifier?: string;
  version?: string;
  transport?: { type?: string };
  environmentVariables?: Array<{
    name?: string;
    description?: string;
    isRequired?: boolean;
    isSecret?: boolean;
  }>;
}

interface McpRegistryRemote {
  type?: string;
  url?: string;
  headers?: Array<{
    name?: string;
    description?: string;
    value?: string;
    isRequired?: boolean;
    isSecret?: boolean;
  }>;
}

interface McpRegistryServerEntry {
  server?: {
    name?: string;
    title?: string;
    description?: string;
    version?: string;
    repository?: { url?: string };
    packages?: McpRegistryPackage[];
    remotes?: McpRegistryRemote[];
  };
}

interface SkillsShItem {
  id?: string;
  source?: string;
  skillId?: string;
  name?: string;
  installs?: number;
}

export interface CachedDocsEntry {
  fetchedAt: number;
  markdown: string;
}

export interface MarketplaceMetaCache {
  syncedAt: number;
  repoStars: Record<string, number>;
  skillInstalls: Record<string, number>;
  discoverMcps?: {
    fetchedAt: number;
    items: Array<Omit<MarketplaceMcpItem, 'installed'>>;
    nextCursor?: string;
  };
  discoverSkills?: {
    fetchedAt: number;
    items: Array<Omit<MarketplaceSkillItem, 'installed'>>;
  };
  docsCache?: Record<string, CachedDocsEntry>;
}

export interface InstalledSkillTracking {
  name: string;
  repo: string;
  skillId: string;
  rawPath?: string;
  branch?: string;
  skillDir?: string;
  fileCount?: number;
  packageVersion?: number;
  treeSha?: string;
  sha256: string;
  installedAt: number;
}

export interface InstalledMcpTracking {
  id: string;
  name: string;
  source: 'curated' | 'registry';
  version?: string;
  repositoryUrl?: string;
  installedAt: number;
}

export interface InstalledPluginLedger {
  skills: Record<string, InstalledSkillTracking>;
  mcps: Record<string, InstalledMcpTracking>;
}

function getCacheFilePath(overrideDataDir?: string): string {
  return path.join(overrideDataDir || getDataPath(), 'ecosystem-marketplace-cache.json');
}

function getInstalledLedgerPath(overrideDataDir?: string): string {
  return path.join(overrideDataDir || getDataPath(), 'ecosystem-installed.json');
}

export function readMarketplaceCache(overrideDataDir?: string): MarketplaceMetaCache {
  const filePath = getCacheFilePath(overrideDataDir);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<MarketplaceMetaCache>;
      return {
        syncedAt: typeof parsed.syncedAt === 'number' ? parsed.syncedAt : 0,
        repoStars: parsed.repoStars && typeof parsed.repoStars === 'object' ? parsed.repoStars : {},
        skillInstalls: parsed.skillInstalls && typeof parsed.skillInstalls === 'object' ? parsed.skillInstalls : {},
        ...(parsed.discoverMcps && Array.isArray(parsed.discoverMcps.items) ? { discoverMcps: parsed.discoverMcps } : {}),
        ...(parsed.discoverSkills && Array.isArray(parsed.discoverSkills.items) ? { discoverSkills: parsed.discoverSkills } : {}),
        ...(parsed.docsCache && typeof parsed.docsCache === 'object' ? { docsCache: parsed.docsCache } : {}),
      };
    }
  } catch {
    // ignore corrupt cache
  }
  return { syncedAt: 0, repoStars: {}, skillInstalls: {} };
}

export function writeMarketplaceCache(cache: MarketplaceMetaCache, overrideDataDir?: string): void {
  const filePath = getCacheFilePath(overrideDataDir);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(cache, null, 2), 'utf-8');
  } catch {
    // ignore write failure
  }
}

export function readInstalledPluginLedger(overrideDataDir?: string): InstalledPluginLedger {
  const filePath = getInstalledLedgerPath(overrideDataDir);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<InstalledPluginLedger>;
      return {
        skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : {},
        mcps: parsed.mcps && typeof parsed.mcps === 'object' ? parsed.mcps : {},
      };
    }
  } catch {
    // ignore corrupt ledger
  }
  return { skills: {}, mcps: {} };
}

export function writeInstalledPluginLedger(ledger: InstalledPluginLedger, overrideDataDir?: string): void {
  const filePath = getInstalledLedgerPath(overrideDataDir);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(ledger, null, 2), 'utf-8');
  } catch {
    // ignore write failure
  }
}

export function extractGitHubRepoSlug(repositoryUrl?: string): string | null {
  if (!repositoryUrl) return null;
  const m = /github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/i.exec(repositoryUrl);
  if (!m) return null;
  return `${m[1]}/${m[2].replace(/\.git$/i, '')}`;
}

export function sanitizeSkillDirName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('非法的技能名称');
  }
  return cleaned;
}

export function parseRegistryServerEntry(
  entry: McpRegistryServerEntry,
  existingMcpNames: Set<string>,
  cache?: MarketplaceMetaCache
): MarketplaceMcpItem | null {
  const srv = entry?.server;
  if (!srv?.name) return null;

  const shortName = srv.name.includes('/') ? srv.name.split('/').pop() || srv.name : srv.name;
  const title = srv.title?.trim() || shortName;
  const description = (srv.description || '来自官方 MCP Registry').trim();
  const configFields: MarketplaceEnvField[] = [];
  let transport: IMcpServerTransport | null = null;

  const pkg = Array.isArray(srv.packages)
    ? srv.packages.find((p) => p.registryType === 'npm' || p.registryType === 'pypi') || srv.packages[0]
    : undefined;

  if (pkg?.identifier) {
    const env: Record<string, string> = {};
    for (const ev of pkg.environmentVariables || []) {
      if (!ev.name) continue;
      env[ev.name] = '';
      configFields.push({
        key: ev.name,
        label: ev.name,
        placeholder: ev.description || `填写 ${ev.name}`,
        required: Boolean(ev.isRequired),
        secret: ev.isSecret !== false,
        target: 'env',
      });
    }
    if (pkg.registryType === 'pypi') {
      transport = { type: 'stdio', command: 'uvx', args: [pkg.identifier], env };
    } else if (pkg.registryType === 'oci') {
      transport = { type: 'stdio', command: 'docker', args: ['run', '-i', '--rm', pkg.identifier], env };
    } else {
      transport = { type: 'stdio', command: 'npx', args: ['-y', pkg.identifier], env };
    }
  } else if (Array.isArray(srv.remotes) && srv.remotes[0]?.url) {
    const remote = srv.remotes[0];
    const headers: Record<string, string> = {};
    for (const h of remote.headers || []) {
      if (!h.name) continue;
      headers[h.name] = h.value || '';
      if (!h.value || h.value.includes('{')) {
        configFields.push({
          key: `HEADER_${h.name}`,
          label: `${h.name} 请求头`,
          placeholder: h.description || h.value || `填写 ${h.name}`,
          required: Boolean(h.isRequired),
          secret: h.isSecret !== false,
          target: 'header',
          headerName: h.name,
          defaultValue: h.value,
        });
      }
    }
    const rType = (remote.type || '').toLowerCase();
    transport = {
      type: rType === 'sse' ? 'sse' : rType === 'streamable-http' ? 'streamable_http' : 'http',
      url: remote.url!,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
  }

  if (!transport) return null;

  const repoUrl = srv.repository?.url;
  const repoSlug = extractGitHubRepoSlug(repoUrl);
  const stars = repoSlug && cache ? cache.repoStars[repoSlug] : undefined;
  const author = srv.name.includes('/') ? srv.name.split('/')[0] : undefined;

  return {
    id: `registry:${srv.name}`,
    name: shortName,
    title,
    description,
    category: '官方 Registry',
    source: 'registry',
    author,
    transport,
    ...(configFields.length > 0 ? { configFields } : {}),
    repositoryUrl: repoUrl,
    version: srv.version,
    ...(typeof stars === 'number' ? { stars } : {}),
    installed: existingMcpNames.has(shortName),
  };
}

export function applyMcpConfigFields(
  baseTransport: IMcpServerTransport,
  configFields: MarketplaceEnvField[] | undefined,
  fieldValues: Record<string, string> | undefined
): IMcpServerTransport {
  const values = fieldValues || {};
  const transport = structuredClone(baseTransport);

  for (const field of configFields || []) {
    const rawVal = (values[field.key] ?? field.defaultValue ?? '').trim();
    if (!rawVal) continue;
    if (field.target === 'arg' && transport.type === 'stdio' && typeof field.argIndex === 'number') {
      const nextArgs = [...(transport.args || [])];
      nextArgs[field.argIndex] = rawVal;
      transport.args = nextArgs;
    } else if (field.target === 'header' && transport.type !== 'stdio') {
      const headerName = field.headerName || field.key;
      transport.headers = { ...transport.headers, [headerName]: rawVal };
    } else if (transport.type === 'stdio') {
      transport.env = { ...transport.env, [field.key]: rawVal };
    }
  }

  return transport;
}

async function fetchMcpRegistryPage(
  url: string,
  existingMcpNames: Set<string>,
  cache: MarketplaceMetaCache,
  fetchImpl: typeof fetch
): Promise<{ items: MarketplaceMcpItem[]; nextCursor?: string; ok: boolean }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
    try {
      const resp = await fetchImpl(url, { signal: controller.signal });
      if (!resp.ok) {
        return { items: [], ok: false };
      }
      const json = (await resp.json()) as {
        servers?: McpRegistryServerEntry[];
        metadata?: { nextCursor?: string; count?: number };
      };
      const items: MarketplaceMcpItem[] = [];
      for (const entry of json.servers || []) {
        const parsed = parseRegistryServerEntry(entry, existingMcpNames, cache);
        if (parsed) items.push(parsed);
      }
      return {
        items,
        nextCursor: json.metadata?.nextCursor || undefined,
        ok: true,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { items: [], ok: false };
  }
}

function stripInstalledMcpFlag(item: MarketplaceMcpItem): Omit<MarketplaceMcpItem, 'installed'> {
  const { installed: _installed, ...rest } = item;
  return rest;
}

function stripInstalledSkillFlag(item: MarketplaceSkillItem): Omit<MarketplaceSkillItem, 'installed'> {
  const { installed: _installed, ...rest } = item;
  return rest;
}

function hydrateMcpWithLocalState(
  item: Omit<MarketplaceMcpItem, 'installed'>,
  existingMcpNames: Set<string>,
  cache: MarketplaceMetaCache,
  ledger: InstalledPluginLedger
): MarketplaceMcpItem {
  const repoSlug = extractGitHubRepoSlug(item.repositoryUrl);
  const stars = item.stars ?? (repoSlug ? cache.repoStars[repoSlug] : undefined);
  const tracked = ledger.mcps[item.name];
  return Object.assign({}, item, {
    ...(typeof stars === 'number' ? { stars } : {}),
    ...(tracked?.version ? { installedVersion: tracked.version } : {}),
    installed: existingMcpNames.has(item.name),
  });
}

function mapSkillsShRow(
  row: SkillsShItem,
  existingSkillNames: Set<string>,
  cache: MarketplaceMetaCache
): MarketplaceSkillItem | null {
  const repo = (row.source || '').trim();
  const skillId = (row.skillId || row.name || '').trim();
  const name = (row.name || skillId).trim();
  if (!repo || !skillId || !name) return null;
  const stars = cache.repoStars[repo];
  return {
    id: `skills.sh:${row.id || `${repo}/${skillId}`}`,
    name,
    description: `来自 ${repo}（skills.sh 社区高安装量技能）`,
    category: 'skills.sh 社区',
    source: 'skills.sh',
    author: repo.split('/')[0],
    repo,
    repositoryUrl: `https://github.com/${repo}`,
    skillId,
    ...(typeof stars === 'number' ? { stars } : {}),
    installs: typeof row.installs === 'number' ? row.installs : undefined,
    installed: existingSkillNames.has(name),
  };
}

export async function searchMcpMarketplace(
  query: string,
  existingMcpNames: Set<string>,
  fetchImpl: typeof fetch = fetch,
  overrideDataDir?: string,
  cursor?: string
): Promise<MarketplaceSearchMcpResult> {
  const cache = readMarketplaceCache(overrideDataDir);
  const ledger = readInstalledPluginLedger(overrideDataDir);
  const q = query.trim().toLowerCase();

  if (cursor) {
    const cursorUrl = q
      ? `https://registry.modelcontextprotocol.io/v0.1/servers?search=${encodeURIComponent(query.trim())}&limit=80&cursor=${encodeURIComponent(cursor)}`
      : `https://registry.modelcontextprotocol.io/v0.1/servers?limit=80&cursor=${encodeURIComponent(cursor)}`;
    const pageRes = await fetchMcpRegistryPage(cursorUrl, existingMcpNames, cache, fetchImpl);
    const seen = new Set<string>();
    const deduped: MarketplaceMcpItem[] = [];
    for (const item of pageRes.items) {
      const lower = item.name.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      deduped.push(hydrateMcpWithLocalState(item, existingMcpNames, cache, ledger));
    }
    return {
      items: deduped,
      nextCursor: pageRes.nextCursor,
      remoteUnavailable: !pageRes.ok,
    };
  }

  const curatedMatches: MarketplaceMcpItem[] = CURATED_MCP_CATALOG.filter(
    (item) =>
      !q ||
      item.name.toLowerCase().includes(q) ||
      item.title.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q)
  ).map((item) => hydrateMcpWithLocalState(item, existingMcpNames, cache, ledger));

  const seenNames = new Set(curatedMatches.map((i) => i.name.toLowerCase()));

  if (!q) {
    const cachedDiscover = cache.discoverMcps;
    const isFreshDiscover =
      cachedDiscover && Date.now() - cachedDiscover.fetchedAt < CACHE_TTL_MS && cachedDiscover.items.length > 0;
    if (isFreshDiscover) {
      const discoverItems: MarketplaceMcpItem[] = [];
      for (const raw of cachedDiscover.items) {
        const lowerName = raw.name.toLowerCase();
        if (seenNames.has(lowerName)) continue;
        seenNames.add(lowerName);
        discoverItems.push(hydrateMcpWithLocalState(raw, existingMcpNames, cache, ledger));
      }
      const items = [...curatedMatches, ...discoverItems];
      return {
        items,
        nextCursor: cachedDiscover.nextCursor,
        totalAvailable: items.length,
      };
    }

    let remoteUnavailable = false;
    const fetchedRaw: Array<Omit<MarketplaceMcpItem, 'installed'>> = [];
    const seenRemote = new Set<string>();

    const page1 = await fetchMcpRegistryPage(
      'https://registry.modelcontextprotocol.io/v0.1/servers?limit=80',
      existingMcpNames,
      cache,
      fetchImpl
    );
    if (!page1.ok) {
      remoteUnavailable = true;
    } else {
      for (const item of page1.items) {
        const lower = item.name.toLowerCase();
        if (seenRemote.has(lower)) continue;
        seenRemote.add(lower);
        fetchedRaw.push(stripInstalledMcpFlag(item));
      }
    }

    let finalNextCursor = page1.nextCursor;
    if (page1.ok && page1.nextCursor) {
      const page2 = await fetchMcpRegistryPage(
        `https://registry.modelcontextprotocol.io/v0.1/servers?limit=80&cursor=${encodeURIComponent(page1.nextCursor)}`,
        existingMcpNames,
        cache,
        fetchImpl
      );
      if (page2.ok) {
        for (const item of page2.items) {
          const lower = item.name.toLowerCase();
          if (seenRemote.has(lower)) continue;
          seenRemote.add(lower);
          fetchedRaw.push(stripInstalledMcpFlag(item));
        }
        finalNextCursor = page2.nextCursor;
      }
    }

    if (fetchedRaw.length > 0) {
      const latestCache = readMarketplaceCache(overrideDataDir);
      writeMarketplaceCache(
        Object.assign({}, latestCache, {
          discoverMcps: {
            fetchedAt: Date.now(),
            items: fetchedRaw,
            ...(finalNextCursor ? { nextCursor: finalNextCursor } : {}),
          },
        }),
        overrideDataDir
      );
    }

    const sourceList = fetchedRaw.length > 0 ? fetchedRaw : cachedDiscover?.items || [];
    const discoverItems: MarketplaceMcpItem[] = [];
    for (const raw of sourceList) {
      const lowerName = raw.name.toLowerCase();
      if (seenNames.has(lowerName)) continue;
      seenNames.add(lowerName);
      discoverItems.push(hydrateMcpWithLocalState(raw, existingMcpNames, cache, ledger));
    }

    const items = [...curatedMatches, ...discoverItems];
    return {
      items,
      ...(finalNextCursor || cachedDiscover?.nextCursor ? { nextCursor: finalNextCursor || cachedDiscover?.nextCursor } : {}),
      totalAvailable: items.length,
      ...(remoteUnavailable ? { remoteUnavailable } : {}),
    };
  }

  const searchRes = await fetchMcpRegistryPage(
    `https://registry.modelcontextprotocol.io/v0.1/servers?search=${encodeURIComponent(query.trim())}&limit=40`,
    existingMcpNames,
    cache,
    fetchImpl
  );
  const remoteItems: MarketplaceMcpItem[] = [];
  for (const item of searchRes.items) {
    const lowerName = item.name.toLowerCase();
    if (seenNames.has(lowerName)) continue;
    seenNames.add(lowerName);
    remoteItems.push(hydrateMcpWithLocalState(item, existingMcpNames, cache, ledger));
  }

  return {
    items: [...curatedMatches, ...remoteItems],
    ...(searchRes.nextCursor ? { nextCursor: searchRes.nextCursor } : {}),
    remoteUnavailable: !searchRes.ok,
  };
}

const DISCOVER_SKILL_TOPICS = ['agent', 'react', 'python', 'design', 'git', 'doc'];

async function fetchSkillsShBatch(
  queryTerm: string,
  limit: number,
  fetchImpl: typeof fetch
): Promise<{ rows: SkillsShItem[]; ok: boolean }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
    try {
      const url = `https://skills.sh/api/search?q=${encodeURIComponent(queryTerm)}&limit=${limit}`;
      const resp = await fetchImpl(url, { signal: controller.signal });
      if (!resp.ok) return { rows: [], ok: false };
      const json = (await resp.json()) as { skills?: SkillsShItem[] };
      return { rows: json.skills || [], ok: true };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { rows: [], ok: false };
  }
}

export async function searchSkillsMarketplace(
  query: string,
  existingSkillNames: Set<string>,
  fetchImpl: typeof fetch = fetch,
  overrideDataDir?: string
): Promise<MarketplaceSearchSkillsResult> {
  const cache = readMarketplaceCache(overrideDataDir);
  const q = query.trim().toLowerCase();

  const curatedMatches: MarketplaceSkillItem[] = CURATED_SKILL_CATALOG.filter(
    (item) =>
      !q ||
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q)
  ).map((item) => {
    const stars = cache.repoStars[item.repo];
    const installs = cache.skillInstalls[`${item.repo}/${item.skillId}`] ?? cache.skillInstalls[item.name];
    return Object.assign({}, item, {
      ...(typeof stars === 'number' ? { stars } : {}),
      ...(typeof installs === 'number' ? { installs } : {}),
      installed: existingSkillNames.has(item.name),
    });
  });

  const seenNames = new Set(curatedMatches.map((i) => i.name.toLowerCase()));

  if (!q) {
    const cachedDiscover = cache.discoverSkills;
    const isFreshDiscover =
      cachedDiscover && Date.now() - cachedDiscover.fetchedAt < CACHE_TTL_MS && cachedDiscover.items.length > 0;

    if (isFreshDiscover) {
      const discoverItems: MarketplaceSkillItem[] = [];
      for (const raw of cachedDiscover.items) {
        const lower = raw.name.toLowerCase();
        if (seenNames.has(lower)) continue;
        seenNames.add(lower);
        const stars = cache.repoStars[raw.repo] ?? raw.stars;
        discoverItems.push(
          Object.assign({}, raw, {
            ...(typeof stars === 'number' ? { stars } : {}),
            installed: existingSkillNames.has(raw.name),
          })
        );
      }
      return { items: [...curatedMatches, ...discoverItems] };
    }

    const batches = await Promise.all(
      DISCOVER_SKILL_TOPICS.map((topic) => fetchSkillsShBatch(topic, 25, fetchImpl))
    );
    const anyOk = batches.some((b) => b.ok);
    const fetchedMap = new Map<string, MarketplaceSkillItem>();
    for (const batch of batches) {
      for (const row of batch.rows) {
        const mapped = mapSkillsShRow(row, existingSkillNames, cache);
        if (!mapped) continue;
        const lower = mapped.name.toLowerCase();
        const prev = fetchedMap.get(lower);
        if (!prev || (mapped.installs || 0) > (prev.installs || 0)) {
          fetchedMap.set(lower, mapped);
        }
      }
    }

    const sortedFetched = Array.from(fetchedMap.values()).toSorted(
      (a, b) => (b.installs || 0) - (a.installs || 0)
    );
    if (sortedFetched.length > 0) {
      const latestCache = readMarketplaceCache(overrideDataDir);
      writeMarketplaceCache(
        Object.assign({}, latestCache, {
          discoverSkills: {
            fetchedAt: Date.now(),
            items: sortedFetched.map(stripInstalledSkillFlag),
          },
        }),
        overrideDataDir
      );
    }

    const sourceList = sortedFetched.length > 0 ? sortedFetched.map(stripInstalledSkillFlag) : cachedDiscover?.items || [];
    const discoverItems: MarketplaceSkillItem[] = [];
    for (const raw of sourceList) {
      const lower = raw.name.toLowerCase();
      if (seenNames.has(lower)) continue;
      seenNames.add(lower);
      discoverItems.push(Object.assign({}, raw, { installed: existingSkillNames.has(raw.name) }));
    }

    return {
      items: [...curatedMatches, ...discoverItems],
      ...(!anyOk && sortedFetched.length === 0 ? { remoteUnavailable: true } : {}),
    };
  }

  if (q.length < 2) {
    return { items: curatedMatches };
  }

  const batch = await fetchSkillsShBatch(query.trim(), 40, fetchImpl);
  const remoteItems: MarketplaceSkillItem[] = [];
  for (const row of batch.rows) {
    const mapped = mapSkillsShRow(row, existingSkillNames, cache);
    if (!mapped) continue;
    if (seenNames.has(mapped.name.toLowerCase())) continue;
    seenNames.add(mapped.name.toLowerCase());
    remoteItems.push(mapped);
  }

  return {
    items: [...curatedMatches, ...remoteItems],
    remoteUnavailable: !batch.ok,
  };
}

export async function syncMarketplaceMetadata(
  options: {
    force?: boolean;
    fetchImpl?: typeof fetch;
    overrideDataDir?: string;
    existingMcpNames?: Set<string>;
    existingSkillNames?: Set<string>;
  } = {}
): Promise<MarketplaceSyncResult> {
  const fetchImpl = options.fetchImpl || fetch;
  const prevCache = readMarketplaceCache(options.overrideDataDir);
  const isFresh = !options.force && Date.now() - prevCache.syncedAt < CACHE_TTL_MS && Object.keys(prevCache.repoStars).length > 0;

  const repoStars = { ...prevCache.repoStars };
  const skillInstalls = { ...prevCache.skillInstalls };
  let starsUpdated = 0;

  if (!isFresh) {
    const uniqueRepos = new Set<string>();
    for (const m of CURATED_MCP_CATALOG) {
      const slug = extractGitHubRepoSlug(m.repositoryUrl);
      if (slug) uniqueRepos.add(slug);
    }
    for (const s of CURATED_SKILL_CATALOG) {
      if (s.repo) uniqueRepos.add(s.repo);
    }

    const starResults = await Promise.all(
      Array.from(uniqueRepos).map(async (slug) => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
          try {
            const resp = await fetchImpl(`https://api.github.com/repos/${slug}`, {
              headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'EthanToken-Desktop' },
              signal: controller.signal,
            });
            if (!resp.ok) return null;
            const json = (await resp.json()) as { stargazers_count?: number };
            if (typeof json.stargazers_count === 'number') {
              return { slug, stars: json.stargazers_count };
            }
            return null;
          } finally {
            clearTimeout(timer);
          }
        } catch {
          return null;
        }
      })
    );

    for (const item of starResults) {
      if (item) {
        repoStars[item.slug] = item.stars;
        starsUpdated += 1;
      }
    }

    const skillQueries = ['frontend', 'pdf', 'testing', 'debug'];
    const skillBatches = await Promise.all(
      skillQueries.map(async (term) => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
          try {
            const resp = await fetchImpl(`https://skills.sh/api/search?q=${encodeURIComponent(term)}&limit=20`, {
              signal: controller.signal,
            });
            if (!resp.ok) return [] as SkillsShItem[];
            const json = (await resp.json()) as { skills?: SkillsShItem[] };
            return json.skills || [];
          } finally {
            clearTimeout(timer);
          }
        } catch {
          return [] as SkillsShItem[];
        }
      })
    );

    for (const batch of skillBatches) {
      for (const row of batch) {
        if (typeof row.installs !== 'number') continue;
        if (row.source && row.skillId) {
          skillInstalls[`${row.source}/${row.skillId}`] = row.installs;
        }
        if (row.name) {
          const prev = skillInstalls[row.name] || 0;
          if (row.installs > prev) skillInstalls[row.name] = row.installs;
        }
      }
    }

    writeMarketplaceCache(
      Object.assign({}, prevCache, {
        syncedAt: Date.now(),
        repoStars,
        skillInstalls,
      }),
      options.overrideDataDir
    );
  }

  let updatesAvailable = 0;
  try {
    const check = await checkMarketplaceUpdates({
      fetchImpl,
      overrideDataDir: options.overrideDataDir,
      existingMcpNames: options.existingMcpNames,
      existingSkillNames: options.existingSkillNames,
    });
    updatesAvailable = check.updates.length;
  } catch {
    updatesAvailable = 0;
  }

  return {
    syncedAt: readMarketplaceCache(options.overrideDataDir).syncedAt || Date.now(),
    mcpCount: CURATED_MCP_CATALOG.length,
    skillCount: CURATED_SKILL_CATALOG.length,
    starsUpdated,
    updatesAvailable,
  };
}

export function normalizeSkillMarkdownContent(rawMarkdown: string, fallbackName: string): string {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  if (/^---\n[\s\S]*?\n---/.test(normalized)) {
    return normalized;
  }
  const firstHeading = /^#\s+(.+)$/m.exec(normalized)?.[1]?.trim() || fallbackName;
  return [
    '---',
    `name: ${fallbackName}`,
    `description: ${firstHeading.replace(/[:\n]/g, ' ')}`,
    '---',
    '',
    normalized,
  ].join('\n');
}

export function parseGitHubSkillSpecifier(inputRepo: string, inputSkillId?: string): { repo: string; skillId: string } {
  let clean = inputRepo.trim();
  clean = clean.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '');
  let skillId = inputSkillId?.trim() || '';

  if (clean.includes('@')) {
    const [r, s] = clean.split('@', 2);
    clean = r.trim();
    if (!skillId && s) skillId = s.trim();
  }

  const segments = clean.split('/').filter(Boolean);
  if (segments.length < 2) {
    throw new Error('请输入有效仓库名，例如 anthropics/skills 或 owner/repo@skill');
  }
  const owner = segments[0];
  const repoName = segments[1];
  if (
    owner === '.' ||
    owner === '..' ||
    repoName === '.' ||
    repoName === '..' ||
    segments.some((s) => s === '.' || s === '..') ||
    !SAFE_SEGMENT_RE.test(owner) ||
    !SAFE_SEGMENT_RE.test(repoName)
  ) {
    throw new Error('仓库名称包含非法字符');
  }
  if (!skillId && segments.length > 2) {
    skillId = segments[segments.length - 1];
  }
  if (!skillId) {
    skillId = repoName;
  }
  if (skillId === '.' || skillId === '..' || skillId.includes('..') || /[\\/]/.test(skillId)) {
    throw new Error('技能名称包含非法路径字符');
  }
  return { repo: `${owner}/${repoName}`, skillId };
}

export interface SkillPackageFile {
  relativePath: string;
  content: Buffer;
  executable?: boolean;
}

export interface DownloadedSkillPackage {
  skillName: string;
  markdown: string;
  repo: string;
  skillId: string;
  branch: string;
  rawPath: string;
  skillDir: string;
  files: SkillPackageFile[];
  sha256: string;
  treeSha?: string;
  partialFallback?: boolean;
}

function isSafeRelativePackagePath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) {
    return false;
  }
  const segments = relPath.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    return false;
  }
  return true;
}

function shouldSkipPackagePath(relPath: string): boolean {
  const segments = relPath.split('/');
  return segments.some((seg) => NOISE_PACKAGE_SEGMENTS.has(seg));
}

function isExecutableContentOrPath(relPath: string, content: Buffer): boolean {
  if (relPath.startsWith('bin/') || relPath.endsWith('.sh')) {
    return true;
  }
  return content.length >= 2 && content[0] === 0x23 && content[1] === 0x21; // #!
}

function computePackageSha256(files: SkillPackageFile[]): string {
  const hash = crypto.createHash('sha256');
  const sorted = [...files].toSorted((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  for (const f of sorted) {
    hash.update(f.relativePath, 'utf-8');
    hash.update('\0');
    hash.update(String(f.content.length));
    hash.update('\0');
    hash.update(f.content);
  }
  return hash.digest('hex');
}

function encodeRepoPathSegments(repoRelPath: string): string {
  return repoRelPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function fetchTextWithTimeout(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(url, { signal: controller.signal });
      if (!resp.ok) return null;
      const text = await resp.text();
      if (!text.trim() || Buffer.byteLength(text, 'utf-8') > MAX_SKILL_BYTES) return null;
      return text;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function fetchBufferWithTimeout(
  url: string,
  timeoutMs: number,
  maxBytes: number,
  fetchImpl: typeof fetch
): Promise<Buffer | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(url, {
        headers: { 'User-Agent': 'EthanToken-Desktop' },
        signal: controller.signal,
      });
      if (!resp.ok) return null;
      const lenHeader = resp.headers.get('content-length');
      if (lenHeader) {
        const declared = Number(lenHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          return null;
        }
      }
      const arr = await resp.arrayBuffer();
      if (arr.byteLength > maxBytes) {
        return null;
      }
      return Buffer.from(arr);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function locateSkillMarkdownOnGitHub(
  repo: string,
  skillId: string,
  rawPath: string | undefined,
  fetchImpl: typeof fetch
): Promise<{ branch: string; relPath: string; skillDir: string; rawText: string } | null> {
  const candidatePaths: string[] = [];
  if (rawPath?.trim()) {
    const cleanRaw = rawPath.trim().replace(/^\/+/, '');
    if (cleanRaw.includes('..')) throw new Error('非法的技能文件路径');
    candidatePaths.push(cleanRaw);
  }
  candidatePaths.push(
    `skills/${skillId}/SKILL.md`,
    `${skillId}/SKILL.md`,
    `.claude/skills/${skillId}/SKILL.md`,
    `.agents/skills/${skillId}/SKILL.md`,
    'SKILL.md'
  );
  const uniquePaths = Array.from(new Set(candidatePaths));

  const tryBranches = async (branches: string[]) => {
    const probes: Array<{ branch: string; relPath: string; url: string }> = [];
    for (const branch of branches) {
      for (const relPath of uniquePaths) {
        probes.push({
          branch,
          relPath,
          url: `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${encodeRepoPathSegments(relPath)}`,
        });
      }
    }
    const results = await Promise.all(
      probes.map(async (p) => {
        const text = await fetchTextWithTimeout(p.url, REMOTE_TIMEOUT_MS, fetchImpl);
        return text ? { branch: p.branch, relPath: p.relPath, rawText: text } : null;
      })
    );
    return results.find((r): r is { branch: string; relPath: string; rawText: string } => r !== null) || null;
  };

  let hit = await tryBranches(['main', 'master']);
  if (!hit) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
      try {
        const repoResp = await fetchImpl(`https://api.github.com/repos/${repo}`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'EthanToken-Desktop' },
          signal: controller.signal,
        });
        if (repoResp.ok) {
          const json = (await repoResp.json()) as { default_branch?: string };
          const defaultBranch = json.default_branch?.trim();
          if (defaultBranch && defaultBranch !== 'main' && defaultBranch !== 'master') {
            hit = await tryBranches([defaultBranch]);
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // ignore default branch lookup failure
    }
  }

  if (!hit) return null;
  const slashIdx = hit.relPath.lastIndexOf('/');
  const skillDir = slashIdx >= 0 ? hit.relPath.slice(0, slashIdx) : '';
  return { ...hit, skillDir };
}

interface GitTreeEntry {
  path?: string;
  mode?: string;
  type?: string;
  size?: number;
}

async function fetchSkillFilesViaGitTree(
  repo: string,
  branch: string,
  skillDir: string,
  rawSkillRelPath: string,
  normalizedMarkdown: string,
  fetchImpl: typeof fetch
): Promise<{ files: SkillPackageFile[]; treeSha?: string } | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
    let treeJson: { sha?: string; truncated?: boolean; tree?: GitTreeEntry[] } | null = null;
    try {
      const resp = await fetchImpl(
        `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
        {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'EthanToken-Desktop' },
          signal: controller.signal,
        }
      );
      if (!resp.ok) return null;
      treeJson = (await resp.json()) as { sha?: string; truncated?: boolean; tree?: GitTreeEntry[] };
    } finally {
      clearTimeout(timer);
    }

    if (!treeJson || treeJson.truncated || !Array.isArray(treeJson.tree)) {
      return null;
    }

    const dirPrefix = skillDir ? `${skillDir}/` : '';
    const targets: Array<{ repoPath: string; relativePath: string; mode?: string; size?: number }> = [];
    let totalBytes = Buffer.byteLength(normalizedMarkdown, 'utf-8');

    for (const entry of treeJson.tree) {
      if (entry.type !== 'blob' || typeof entry.path !== 'string') continue;
      if (dirPrefix && !entry.path.startsWith(dirPrefix)) continue;
      const rel = dirPrefix ? entry.path.slice(dirPrefix.length) : entry.path;
      if (!isSafeRelativePackagePath(rel) || shouldSkipPackagePath(rel)) continue;
      if (entry.path === rawSkillRelPath || rel === 'SKILL.md') continue;
      if (typeof entry.size === 'number' && entry.size > MAX_SKILL_SINGLE_FILE_BYTES) {
        return null;
      }
      totalBytes += typeof entry.size === 'number' ? entry.size : 0;
      if (targets.length + 1 > MAX_SKILL_PACKAGE_FILES || totalBytes > MAX_SKILL_PACKAGE_TOTAL_BYTES) {
        return null;
      }
      targets.push({ repoPath: entry.path, relativePath: rel, mode: entry.mode, size: entry.size });
    }

    const files: SkillPackageFile[] = [{ relativePath: 'SKILL.md', content: Buffer.from(normalizedMarkdown, 'utf-8') }];
    let runningBytes = Buffer.byteLength(normalizedMarkdown, 'utf-8');
    let failed = false;

    const concurrency = 6;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      while (cursor < targets.length && !failed) {
        const idx = cursor;
        cursor += 1;
        const target = targets[idx];
        const url = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${encodeRepoPathSegments(target.repoPath)}`;
        const buf = await fetchBufferWithTimeout(url, REMOTE_TIMEOUT_MS, MAX_SKILL_SINGLE_FILE_BYTES, fetchImpl);
        if (!buf) {
          failed = true;
          return;
        }
        runningBytes += buf.length;
        if (runningBytes > MAX_SKILL_PACKAGE_TOTAL_BYTES) {
          failed = true;
          return;
        }
        files.push({
          relativePath: target.relativePath,
          content: buf,
          executable: target.mode === '100755' || isExecutableContentOrPath(target.relativePath, buf),
        });
      }
    });
    await Promise.all(workers);

    if (failed) return null;
    return { files, treeSha: treeJson.sha };
  } catch {
    return null;
  }
}

async function fetchSkillFilesViaZipball(
  repo: string,
  branch: string,
  skillDir: string,
  normalizedMarkdown: string,
  fetchImpl: typeof fetch
): Promise<{ files: SkillPackageFile[] } | null> {
  const zipBuf = await fetchBufferWithTimeout(
    `https://codeload.github.com/${repo}/zip/refs/heads/${encodeURIComponent(branch)}`,
    ZIPBALL_TIMEOUT_MS,
    MAX_SKILL_ZIP_BYTES,
    fetchImpl
  );
  if (!zipBuf) return null;

  return await new Promise<{ files: SkillPackageFile[] } | null>((resolve) => {
    yauzl.fromBuffer(zipBuf, { lazyEntries: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        resolve(null);
        return;
      }

      const files: SkillPackageFile[] = [
        { relativePath: 'SKILL.md', content: Buffer.from(normalizedMarkdown, 'utf-8') },
      ];
      let totalBytes = Buffer.byteLength(normalizedMarkdown, 'utf-8');
      let finished = false;
      const done = (result: { files: SkillPackageFile[] } | null) => {
        if (finished) return;
        finished = true;
        try {
          zipfile.close();
        } catch {
          // ignore close errors
        }
        resolve(result);
      };

      zipfile.on('error', () => done(null));
      zipfile.on('end', () => done({ files }));

      zipfile.on('entry', (entry: yauzl.Entry) => {
        if (finished) return;
        const rawName = entry.fileName.replace(/\\/g, '/');
        if (rawName.endsWith('/')) {
          zipfile.readEntry();
          return;
        }

        // Skip symlinks (POSIX mode 0120000) to avoid path escape
        const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (unixMode === 0o120000) {
          zipfile.readEntry();
          return;
        }

        const firstSlash = rawName.indexOf('/');
        if (firstSlash < 0) {
          zipfile.readEntry();
          return;
        }
        const insideRepoPath = rawName.slice(firstSlash + 1);
        const dirPrefix = skillDir ? `${skillDir}/` : '';
        if (dirPrefix && !insideRepoPath.startsWith(dirPrefix)) {
          zipfile.readEntry();
          return;
        }
        const rel = dirPrefix ? insideRepoPath.slice(dirPrefix.length) : insideRepoPath;
        if (!isSafeRelativePackagePath(rel) || shouldSkipPackagePath(rel) || rel === 'SKILL.md') {
          zipfile.readEntry();
          return;
        }
        if (entry.uncompressedSize > MAX_SKILL_SINGLE_FILE_BYTES) {
          done(null);
          return;
        }
        if (files.length >= MAX_SKILL_PACKAGE_FILES || totalBytes + entry.uncompressedSize > MAX_SKILL_PACKAGE_TOTAL_BYTES) {
          done(null);
          return;
        }

        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            done(null);
            return;
          }
          const chunks: Buffer[] = [];
          let entryBytes = 0;
          readStream.on('data', (chunk: Buffer) => {
            entryBytes += chunk.length;
            if (entryBytes > MAX_SKILL_SINGLE_FILE_BYTES || totalBytes + entryBytes > MAX_SKILL_PACKAGE_TOTAL_BYTES) {
              readStream.destroy();
              done(null);
              return;
            }
            chunks.push(chunk);
          });
          readStream.on('error', () => done(null));
          readStream.on('end', () => {
            if (finished) return;
            const buf = Buffer.concat(chunks);
            totalBytes += buf.length;
            const execPerm = ((entry.externalFileAttributes >>> 16) & 0o111) !== 0;
            files.push({
              relativePath: rel,
              content: buf,
              executable: execPerm || isExecutableContentOrPath(rel, buf),
            });
            zipfile.readEntry();
          });
        });
      });

      zipfile.readEntry();
    });
  });
}

export async function downloadSkillPackageFromGitHub(
  req: InstallSkillRequest,
  fetchImpl: typeof fetch = fetch
): Promise<DownloadedSkillPackage> {
  const { repo, skillId } = parseGitHubSkillSpecifier(req.repo, req.skillId);
  const safeName = sanitizeSkillDirName(req.customName || skillId);

  const located = await locateSkillMarkdownOnGitHub(repo, skillId, req.rawPath, fetchImpl);
  if (!located) {
    throw new Error(`未能在 ${repo} 仓库找到 ${skillId}/SKILL.md，请检查仓库或技能名是否正确`);
  }

  const markdown = normalizeSkillMarkdownContent(located.rawText, safeName);

  // Strategy A: Git Trees API + raw.githubusercontent.com concurrent download
  const treeResult = await fetchSkillFilesViaGitTree(
    repo,
    located.branch,
    located.skillDir,
    located.relPath,
    markdown,
    fetchImpl
  );
  if (treeResult) {
    return {
      skillName: safeName,
      markdown,
      repo,
      skillId,
      branch: located.branch,
      rawPath: located.relPath,
      skillDir: located.skillDir,
      files: treeResult.files,
      sha256: computePackageSha256(treeResult.files),
      treeSha: treeResult.treeSha,
    };
  }

  // Strategy B: Zero-API-rate-limit zipball via codeload.github.com + yauzl
  const zipResult = await fetchSkillFilesViaZipball(
    repo,
    located.branch,
    located.skillDir,
    markdown,
    fetchImpl
  );
  if (zipResult) {
    return {
      skillName: safeName,
      markdown,
      repo,
      skillId,
      branch: located.branch,
      rawPath: located.relPath,
      skillDir: located.skillDir,
      files: zipResult.files,
      sha256: computePackageSha256(zipResult.files),
    };
  }

  // Strategy C: Degraded single SKILL.md fallback when full repo tree/zipball is unreachable
  const fallbackFiles: SkillPackageFile[] = [{ relativePath: 'SKILL.md', content: Buffer.from(markdown, 'utf-8') }];
  return {
    skillName: safeName,
    markdown,
    repo,
    skillId,
    branch: located.branch,
    rawPath: located.relPath,
    skillDir: located.skillDir,
    files: fallbackFiles,
    sha256: computePackageSha256(fallbackFiles),
    partialFallback: true,
  };
}

export async function downloadSkillMarkdownFromGitHub(
  req: InstallSkillRequest,
  fetchImpl: typeof fetch = fetch
): Promise<{ skillName: string; markdown: string; repo: string; skillId: string; rawPath?: string; sha256: string }> {
  const { repo, skillId } = parseGitHubSkillSpecifier(req.repo, req.skillId);
  const safeName = sanitizeSkillDirName(req.customName || skillId);
  const located = await locateSkillMarkdownOnGitHub(repo, skillId, req.rawPath, fetchImpl);
  if (located) {
    const markdown = normalizeSkillMarkdownContent(located.rawText, safeName);
    const sha256 = crypto.createHash('sha256').update(markdown, 'utf-8').digest('hex');
    return {
      skillName: safeName,
      markdown,
      repo,
      skillId,
      rawPath: located.relPath,
      sha256,
    };
  }

  throw new Error(`未能在 ${repo} 仓库找到 ${skillId}/SKILL.md，请检查仓库或技能名是否正确`);
}

function writeSkillPackageFilesToDir(targetDir: string, files: SkillPackageFile[]): void {
  const resolvedRoot = path.resolve(targetDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });
  for (const file of files) {
    if (!isSafeRelativePackagePath(file.relativePath)) {
      throw new Error(`非法的技能相对路径: ${file.relativePath}`);
    }
    const destPath = path.resolve(resolvedRoot, ...file.relativePath.split('/'));
    if (destPath !== resolvedRoot && !destPath.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`技能文件路径越界: ${file.relativePath}`);
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, file.content);
    if (file.executable && process.platform !== 'win32') {
      try {
        fs.chmodSync(destPath, 0o755);
      } catch {
        // ignore chmod failures on filesystems without POSIX permissions
      }
    }
  }
}

export async function importSkillPackageToBackend(
  pkg: Pick<DownloadedSkillPackage, 'skillName' | 'markdown' | 'files' | 'repo' | 'skillId' | 'rawPath' | 'branch' | 'skillDir' | 'sha256' | 'treeSha' | 'partialFallback'>,
  backendImportSkill: (skillPath: string) => Promise<{
    skill_name?: string;
    skill_names?: string[];
    failed?: Array<{ source_name: string; code: string }>;
  }>,
  getUserSkillsDir: () => Promise<string | undefined>,
  overrideDataDir?: string
): Promise<InstallSkillResult> {
  const safeName = sanitizeSkillDirName(pkg.skillName);
  const files = pkg.files.length > 0 ? pkg.files : [{ relativePath: 'SKILL.md', content: Buffer.from(pkg.markdown, 'utf-8') }];
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ethantoken-skill-'));
  const stagingDir = path.join(tmpParent, safeName);

  try {
    writeSkillPackageFilesToDir(stagingDir, files);

    let finalName = safeName;
    let backendSucceeded = false;
    try {
      const res = await backendImportSkill(stagingDir);
      if (res?.failed && res.failed.length > 0) {
        const firstErr = res.failed[0];
        return {
          success: false,
          skillName: safeName,
          error: `${firstErr.source_name}: ${firstErr.code}`,
        };
      }
      finalName = sanitizeSkillDirName(res?.skill_name || res?.skill_names?.[0] || safeName);
      backendSucceeded = true;
    } catch {
      backendSucceeded = false;
    }

    const userSkillsDir = await getUserSkillsDir().catch((): undefined => undefined);
    if (!backendSucceeded && !userSkillsDir) {
      return { success: false, skillName: safeName, error: '无法获取本地 Skills 目录' };
    }

    // Ensure companion directories/files (bin/, schemas/, examples/, etc.) are always synced cleanly
    // into userSkillsDir even if backendImportSkill only registered SKILL.md or threw.
    if (userSkillsDir) {
      const targetDir = path.join(userSkillsDir, finalName);
      writeSkillPackageFilesToDir(targetDir, files);
    }

    if (pkg.repo) {
      const ledger = readInstalledPluginLedger(overrideDataDir);
      ledger.skills[finalName] = {
        name: finalName,
        repo: pkg.repo,
        skillId: pkg.skillId,
        rawPath: pkg.rawPath,
        branch: pkg.branch,
        skillDir: pkg.skillDir,
        fileCount: files.length,
        packageVersion: pkg.partialFallback ? 1 : SKILL_PACKAGE_VERSION,
        treeSha: pkg.treeSha,
        sha256: pkg.sha256 || computePackageSha256(files),
        installedAt: Date.now(),
      };
      writeInstalledPluginLedger(ledger, overrideDataDir);
    }

    return {
      success: true,
      skillName: finalName,
      fileCount: files.length,
      ...(pkg.partialFallback ? { partialFallback: true } : {}),
    };
  } finally {
    fs.rmSync(tmpParent, { recursive: true, force: true });
  }
}

export async function importSkillMarkdownToBackend(
  skillName: string,
  markdown: string,
  backendImportSkill: (skillPath: string) => Promise<{
    skill_name?: string;
    skill_names?: string[];
    failed?: Array<{ source_name: string; code: string }>;
  }>,
  getUserSkillsDir: () => Promise<string | undefined>,
  tracking?: { repo: string; skillId: string; rawPath?: string; sha256?: string; overrideDataDir?: string }
): Promise<InstallSkillResult> {
  const contentBuf = Buffer.from(markdown, 'utf-8');
  return importSkillPackageToBackend(
    {
      skillName,
      markdown,
      repo: tracking?.repo || '',
      skillId: tracking?.skillId || skillName,
      branch: 'main',
      rawPath: tracking?.rawPath || 'SKILL.md',
      skillDir: '',
      files: [{ relativePath: 'SKILL.md', content: contentBuf }],
      sha256: tracking?.sha256 || crypto.createHash('sha256').update(markdown, 'utf-8').digest('hex'),
      partialFallback: true,
    },
    backendImportSkill,
    getUserSkillsDir,
    tracking?.overrideDataDir
  );
}

export async function installMcpItemToBackend(
  req: InstallMcpRequest,
  importServersFn: (
    servers: Array<Pick<IMcpServer, 'name' | 'description' | 'transport' | 'original_json' | 'builtin'>>
  ) => Promise<IMcpServer[]>,
  overrideDataDir?: string
): Promise<InstallMcpResult> {
  const transport = applyMcpConfigFields(req.item.transport, req.item.configFields, req.fieldValues);
  const originalJson = JSON.stringify({ mcpServers: { [req.item.name]: transport } }, null, 2);
  await importServersFn([
    {
      name: req.item.name,
      description: req.item.description,
      transport,
      original_json: originalJson,
      builtin: false,
    },
  ]);

  const ledger = readInstalledPluginLedger(overrideDataDir);
  ledger.mcps[req.item.name] = {
    id: req.item.id,
    name: req.item.name,
    source: req.item.source,
    version: req.item.version,
    repositoryUrl: req.item.repositoryUrl,
    installedAt: Date.now(),
  };
  writeInstalledPluginLedger(ledger, overrideDataDir);

  return { success: true, name: req.item.name };
}

export async function checkMarketplaceUpdates(
  options: {
    fetchImpl?: typeof fetch;
    overrideDataDir?: string;
    existingSkillNames?: Set<string>;
    existingMcpNames?: Set<string>;
  } = {}
): Promise<MarketplaceUpdateCheckResult> {
  const fetchImpl = options.fetchImpl || fetch;
  const ledger = readInstalledPluginLedger(options.overrideDataDir);
  const updates: MarketplaceUpdateItem[] = [];

  const trackedSkills = Object.values(ledger.skills).filter(
    (s) => !options.existingSkillNames || options.existingSkillNames.has(s.name)
  );

  const skillChecks = await Promise.all(
    trackedSkills.map(async (tracked) => {
      const isLegacySingleFile = !tracked.packageVersion || tracked.packageVersion < SKILL_PACKAGE_VERSION;
      try {
        const latest = await downloadSkillPackageFromGitHub(
          {
            repo: tracked.repo,
            skillId: tracked.skillId,
            rawPath: tracked.rawPath,
            customName: tracked.name,
          },
          fetchImpl
        );
        if (latest.sha256 !== tracked.sha256 || (isLegacySingleFile && !latest.partialFallback)) {
          return {
            kind: 'skill' as const,
            id: `curated:${tracked.name}`,
            name: tracked.name,
            currentVersion: isLegacySingleFile ? '单文件版' : tracked.sha256.slice(0, 7),
            latestVersion: isLegacySingleFile ? `完整技能包(${latest.files.length}文件)` : latest.sha256.slice(0, 7),
            repo: tracked.repo,
            skillId: tracked.skillId,
            rawPath: latest.rawPath || tracked.rawPath,
          };
        }
        return null;
      } catch {
        if (isLegacySingleFile) {
          return {
            kind: 'skill' as const,
            id: `curated:${tracked.name}`,
            name: tracked.name,
            currentVersion: '单文件版',
            latestVersion: '完整技能包',
            repo: tracked.repo,
            skillId: tracked.skillId,
            rawPath: tracked.rawPath,
          };
        }
        return null;
      }
    })
  );

  for (const hit of skillChecks) {
    if (hit) updates.push(hit);
  }

  const trackedMcps = Object.values(ledger.mcps).filter(
    (m) =>
      m.source === 'registry' &&
      m.version &&
      (!options.existingMcpNames || options.existingMcpNames.has(m.name))
  );

  const mcpChecks = await Promise.all(
    trackedMcps.map(async (tracked) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
        try {
          const resp = await fetchImpl(
            `https://registry.modelcontextprotocol.io/v0.1/servers?search=${encodeURIComponent(tracked.name)}&limit=5`,
            { signal: controller.signal }
          );
          if (!resp.ok) return null;
          const json = (await resp.json()) as { servers?: McpRegistryServerEntry[] };
          const exact = (json.servers || []).find((entry) => {
            const fullName = entry.server?.name || '';
            const shortName = fullName.includes('/') ? fullName.split('/').pop() : fullName;
            return `registry:${fullName}` === tracked.id || shortName === tracked.name;
          });
          const latestVersion = exact?.server?.version;
          if (latestVersion && latestVersion !== tracked.version) {
            return {
              kind: 'mcp' as const,
              id: tracked.id,
              name: tracked.name,
              currentVersion: tracked.version,
              latestVersion,
            };
          }
          return null;
        } finally {
          clearTimeout(timer);
        }
      } catch {
        return null;
      }
    })
  );

  for (const hit of mcpChecks) {
    if (hit) updates.push(hit);
  }

  return {
    checkedAt: Date.now(),
    updates,
  };
}

export async function updateAllMarketplacePlugins(options: {
  fetchImpl?: typeof fetch;
  overrideDataDir?: string;
  existingSkillNames?: Set<string>;
  existingMcpNames?: Set<string>;
  backendImportSkill: (skillPath: string) => Promise<{
    skill_name?: string;
    skill_names?: string[];
    failed?: Array<{ source_name: string; code: string }>;
  }>;
  getUserSkillsDir: () => Promise<string | undefined>;
}): Promise<MarketplaceUpdateAllResult> {
  const fetchImpl = options.fetchImpl || fetch;
  const check = await checkMarketplaceUpdates({
    fetchImpl,
    overrideDataDir: options.overrideDataDir,
    existingSkillNames: options.existingSkillNames,
    existingMcpNames: options.existingMcpNames,
  });

  const skillUpdates = check.updates.filter((u) => u.kind === 'skill' && u.repo);
  const results = await Promise.all(
    skillUpdates.map(async (u) => {
      try {
        const downloaded = await downloadSkillPackageFromGitHub(
          {
            repo: u.repo!,
            skillId: u.skillId || u.name,
            rawPath: u.rawPath,
            customName: u.name,
          },
          fetchImpl
        );
        const imported = await importSkillPackageToBackend(
          downloaded,
          options.backendImportSkill,
          options.getUserSkillsDir,
          options.overrideDataDir
        );
        if (!imported.success) {
          return { ok: false as const, name: u.name, reason: imported.error || '更新失败' };
        }
        return { ok: true as const, name: u.name };
      } catch (err) {
        return { ok: false as const, name: u.name, reason: err instanceof Error ? err.message : String(err) };
      }
    })
  );

  let updatedCount = 0;
  const failed: Array<{ name: string; reason: string }> = [];
  for (const r of results) {
    if (r.ok) updatedCount += 1;
    else failed.push({ name: r.name, reason: r.reason });
  }

  return { updatedCount, failed };
}

const MAX_README_BYTES = 200 * 1024;

async function fetchRawGitHubReadme(slug: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  const tryBranch = async (branch: string): Promise<string | undefined> => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
      try {
        const resp = await fetchImpl(`https://raw.githubusercontent.com/${slug}/${branch}/README.md`, {
          signal: controller.signal,
        });
        if (!resp.ok) return undefined;
        const text = await resp.text();
        if (!text.trim()) return undefined;
        return text.length > MAX_README_BYTES ? `${text.slice(0, MAX_README_BYTES)}\n\n...` : text;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return undefined;
    }
  };

  return (await tryBranch('HEAD')) ?? (await tryBranch('main')) ?? (await tryBranch('master'));
}

/**
 * Resolve rich documentation (`SKILL.md`, GitHub `README.md`, or curated guides & prompts)
 * for a marketplace card or installed plugin detail view.
 */
export async function getPluginDetails(
  req: PluginDetailRequest,
  options: {
    fetchImpl?: typeof fetch;
    overrideDataDir?: string;
    getUserSkillsDir?: () => Promise<string | undefined>;
    overrideUserSkillsDir?: string;
  } = {}
): Promise<PluginDetailResult> {
  const fetchImpl = options.fetchImpl || fetch;
  const curatedMcp = req.kind === 'mcp' ? CURATED_MCP_CATALOG.find((m) => m.name === req.name || m.id === req.id) : undefined;
  const curatedSkill =
    req.kind === 'skill' ? CURATED_SKILL_CATALOG.find((s) => s.name === req.name || s.id === req.id) : undefined;

  const usageGuide = curatedMcp?.usageGuide ?? curatedSkill?.usageGuide;
  const examplePrompts = curatedMcp?.examplePrompts ?? curatedSkill?.examplePrompts;

  if (req.kind === 'skill' && SAFE_SEGMENT_RE.test(req.name)) {
    try {
      const userSkillsDir =
        options.overrideUserSkillsDir ?? (options.getUserSkillsDir ? await options.getUserSkillsDir() : undefined);
      if (userSkillsDir) {
        const localSkillFile = path.join(userSkillsDir, req.name, 'SKILL.md');
        if (fs.existsSync(localSkillFile)) {
          const localMarkdown = fs.readFileSync(localSkillFile, 'utf-8');
          if (localMarkdown.trim()) {
            return {
              readmeMarkdown: localMarkdown,
              usageGuide,
              examplePrompts,
              resolvedFrom: 'local-skill',
            };
          }
        }
      }
    } catch {
      // fall through to cache / remote
    }
  }

  const cacheKey = `${req.kind}:${req.id || req.name}`;
  const cache = readMarketplaceCache(options.overrideDataDir);
  const cachedDoc = cache.docsCache?.[cacheKey];
  if (cachedDoc && Date.now() - cachedDoc.fetchedAt < CACHE_TTL_MS && cachedDoc.markdown.trim()) {
    return {
      readmeMarkdown: cachedDoc.markdown,
      usageGuide,
      examplePrompts,
      resolvedFrom: req.kind === 'skill' ? 'github-skill' : 'github-readme',
    };
  }

  if (req.kind === 'skill') {
    const repo = req.repo || curatedSkill?.repo;
    const skillId = req.skillId || curatedSkill?.skillId || req.name;
    const rawPath = req.rawPath || curatedSkill?.rawPath;
    if (repo) {
      try {
        const downloaded = await downloadSkillMarkdownFromGitHub(
          {
            repo,
            skillId,
            rawPath,
            customName: req.name,
          },
          fetchImpl
        );
        const latestCache = readMarketplaceCache(options.overrideDataDir);
        writeMarketplaceCache(
          Object.assign({}, latestCache, {
            docsCache: Object.assign({}, latestCache.docsCache || {}, {
              [cacheKey]: { fetchedAt: Date.now(), markdown: downloaded.markdown },
            }),
          }),
          options.overrideDataDir
        );
        return {
          readmeMarkdown: downloaded.markdown,
          usageGuide,
          examplePrompts,
          resolvedFrom: 'github-skill',
        };
      } catch {
        // fallback to repo README below
      }
    }
  }

  const repoUrl = req.repositoryUrl || curatedMcp?.repositoryUrl || curatedSkill?.repositoryUrl;
  const slug = extractGitHubRepoSlug(repoUrl) || (req.repo && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(req.repo) ? req.repo : null);
  if (slug) {
    const readmeMarkdown = await fetchRawGitHubReadme(slug, fetchImpl);
    if (readmeMarkdown) {
      const latestCache = readMarketplaceCache(options.overrideDataDir);
      writeMarketplaceCache(
        Object.assign({}, latestCache, {
          docsCache: Object.assign({}, latestCache.docsCache || {}, {
            [cacheKey]: { fetchedAt: Date.now(), markdown: readmeMarkdown },
          }),
        }),
        options.overrideDataDir
      );
      return {
        readmeMarkdown,
        usageGuide,
        examplePrompts,
        resolvedFrom: 'github-readme',
      };
    }
  }

  if (usageGuide) {
    return {
      usageGuide,
      examplePrompts,
      resolvedFrom: 'curated',
    };
  }

  return {
    readmeMarkdown: `### ${req.name}\n\n暂无在线 README 正文，${repoUrl ? `可前往源码仓库查看详细文档：[${repoUrl}](${repoUrl})` : '可在上方参数区填写配置并点击“检测运行状态”验证可用工具。'}`,
    resolvedFrom: 'fallback',
  };
}
