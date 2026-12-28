import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  clearSyncCache,
  getSshSyncStatus,
  loadSyncConfig,
  readRemoteSnapshots,
  suggestSyncDirs,
  writeLocalSnapshot,
} from './sync.mjs';

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const MAX_LIMIT = 200;
const MAX_DETAIL_TURNS = 500;
const CONTEXT_WARN_THRESHOLD = 150_000;
const CONTEXT_HIGH_THRESHOLD = 300_000;

const require = createRequire(import.meta.url);
let cachedDatabaseSync = undefined;

function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const mod = require('node:sqlite');
    cachedDatabaseSync = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

const MODEL_DISPLAY_MAP = new Map([
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
  ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
  ['gemini-4-hydrogen-tiered-high', 'Gemini 4 Hydrogen Tiered (High)'],
  ['gemini-helium-high', 'Gemini Helium (High)'],
  ['gemini-helium-medium', 'Gemini Helium (Medium)'],
  ['gemini-helium-low', 'Gemini Helium (Low)'],
  ['gemini-helium-xhigh', 'Gemini Helium (XHigh)'],
  ['gemini-helium-tiered-xhigh', 'Gemini Helium Tiered (XHigh)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator-carbon', 'Orchestrator (Carbon)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
  ['claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)'],
  ['checkpoint-summary', 'Checkpoint Compaction'],
  ['unknown', 'Unknown Model'],
]);

/** @type {Map<string, { mtimeMs: number, size: number, fallbackTitle: string, events: Array<object> }>} */
const transcriptCache = new Map();

export function clearCache() {
  transcriptCache.clear();
  clearSyncCache();
}

export function getDataDir(overrideDir) {
  return overrideDir || process.env.ANTIGRAVITY_DATA_DIR || DEFAULT_DATA_DIR;
}

export function getModelDisplayName(modelId) {
  const key = modelId || 'unknown';
  if (MODEL_DISPLAY_MAP.has(key)) {
    return MODEL_DISPLAY_MAP.get(key);
  }
  const parts = key.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return 'Unknown Model';
  const effortSet = new Set(['high', 'medium', 'low', 'xhigh', 'thinking', 'max', 'min']);
  const last = parts[parts.length - 1].toLowerCase();
  const formatWord = (w) => {
    if (/^\d+(\.\d+)?$/.test(w)) return w;
    if (/^m\d+$/i.test(w)) return w.toUpperCase();
    if (w.toLowerCase() === 'xhigh') return 'XHigh';
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  };
  if (parts.length > 1 && effortSet.has(last)) {
    const base = parts.slice(0, -1).map(formatWord).join(' ');
    return `${base} (${formatWord(last)})`;
  }
  return parts.map(formatWord).join(' ');
}

function getDateFormatter(timeZone) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    return new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  }
}

function resolveTimeZone(tz) {
  if (tz) {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
      return tz;
    } catch {
      // fall through to system default
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function formatLocalDate(timestampMs, formatter) {
  if (!Number.isFinite(timestampMs)) return null;
  return formatter.format(new Date(timestampMs));
}

function addCalendarDays(ymd, deltaDays) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function extractFallbackTitle(content, convId) {
  if (typeof content !== 'string' || !content.trim()) {
    return convId.slice(0, 8);
  }
  const match = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const inner = match ? match[1] : content;
  const cleaned = inner.replace(/<[^>]+>/g, ' ').replace(/\r/g, '\n');
  for (const rawLine of cleaned.split('\n')) {
    const trimmed = rawLine.trim().replace(/\s+/g, ' ');
    if (trimmed) {
      return trimmed.length > 64 ? `${trimmed.slice(0, 64)}…` : trimmed;
    }
  }
  return convId.slice(0, 8);
}

export function parseWorkspaceName(workspaceUris) {
  if (!workspaceUris || typeof workspaceUris !== 'string') return 'No Workspace';
  let uris = [];
  try {
    const parsed = JSON.parse(workspaceUris);
    if (Array.isArray(parsed)) uris = parsed;
  } catch {
    if (workspaceUris.startsWith('file://') || /^[A-Za-z]:[\\/]/.test(workspaceUris)) {
      uris = [workspaceUris];
    }
  }
  const first = uris.find((u) => typeof u === 'string' && u.trim());
  if (!first) return 'No Workspace';

  let normalized = first.trim().replace(/^file:\/\/localhost/i, '').replace(/^file:\/\//i, '');
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // keep raw if malformed percent-encoding
  }
  // Strip leading slash before Windows drive letter (e.g. /C:/Users/... -> C:/Users/...)
  normalized = normalized.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  // Normalize Windows backslashes to forward slashes for cross-platform basename parsing
  normalized = normalized.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return 'No Workspace';
  return parts[parts.length - 1] || 'No Workspace';
}

function toSafeNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function parseTranscriptFile(filePath, convId) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split('\n');
  let fallbackTitle = '';
  const events = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    // Grab first USER_INPUT for fallback title when absent from SQLite
    if (!fallbackTitle && line.includes('"USER_INPUT"')) {
      try {
        const obj = JSON.parse(line);
        if (obj && obj.type === 'USER_INPUT') {
          fallbackTitle = extractFallbackTitle(obj.content, convId);
        }
      } catch {
        // ignore partial/corrupt line
      }
      continue;
    }

    // Fast skip lines without token fields
    if (!line.includes('input_tokens') && !line.includes('output_tokens')) {
      continue;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.input_tokens === undefined && obj.cache_read_tokens === undefined && obj.output_tokens === undefined) {
      continue;
    }

    const type = typeof obj.type === 'string' ? obj.type : 'UNKNOWN';
    let model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : '';
    if (!model) {
      model = type === 'CHECKPOINT' ? 'checkpoint-summary' : 'unknown';
    }

    const inputTokens = toSafeNumber(obj.input_tokens);
    const cacheReadTokens = toSafeNumber(obj.cache_read_tokens);
    const outputTokens = toSafeNumber(obj.output_tokens);
    const promptTokens = inputTokens + cacheReadTokens;
    const totalTokens = promptTokens + outputTokens;

    const createdAt = typeof obj.created_at === 'string' ? obj.created_at : null;
    const parsedTs = createdAt ? Date.parse(createdAt) : NaN;
    const timestampMs = Number.isFinite(parsedTs) ? parsedTs : null;

    events.push({
      stepIndex: typeof obj.step_index === 'number' ? obj.step_index : events.length,
      type,
      model,
      createdAt,
      timestampMs,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      promptTokens,
      totalTokens,
    });
  }

  return {
    fallbackTitle: fallbackTitle || convId.slice(0, 8),
    events,
  };
}

function loadConversationMetadata(dataDir) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return new Map();

  const dbPath = path.join(dataDir, 'conversation_summaries.db');
  const metaMap = new Map();
  if (!fs.existsSync(dbPath)) return metaMap;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 1000;');
    } catch {
      // ignore if unsupported in read-only mode
    }

    const parentByConv = new Map();
    try {
      const parentRows = db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all();
      for (const row of parentRows) {
        if (row.conversation_id && row.parent_id) {
          parentByConv.set(row.conversation_id, row.parent_id);
        }
      }
    } catch {
      // table may not exist in older schemas
    }

    const rows = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth, last_modified_time, agent_name
         FROM conversation_summaries`
      )
      .all();

    for (const row of rows) {
      const cid = row.conversation_id;
      if (!cid) continue;
      const parentId = row.parent_conversation_id || parentByConv.get(cid) || '';
      const nestingDepth = Number(row.nesting_depth) || 0;
      metaMap.set(cid, {
        title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : '',
        workspace: parseWorkspaceName(row.workspace_uris),
        parentConversationId: parentId || null,
        isSubagent: Boolean(parentId) || nestingDepth > 0 || Boolean(row.agent_name),
        agentName: row.agent_name || null,
        lastModifiedTime: row.last_modified_time || null,
      });
    }

    for (const [cid, parentId] of parentByConv.entries()) {
      if (!metaMap.has(cid)) {
        metaMap.set(cid, {
          title: '',
          workspace: 'No Workspace',
          parentConversationId: parentId,
          isSubagent: true,
          agentName: null,
          lastModifiedTime: null,
        });
      }
    }
  } catch {
    return new Map();
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
  return metaMap;
}

function scanTranscripts(dataDir) {
  const brainDir = path.join(dataDir, 'brain');
  const seenKeys = new Set();
  const entries = [];

  if (!fs.existsSync(brainDir)) {
    for (const key of transcriptCache.keys()) {
      if (key.startsWith(`${dataDir}::`)) transcriptCache.delete(key);
    }
    return entries;
  }

  let dirEntries;
  try {
    dirEntries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return entries;
  }

  for (const dirent of dirEntries) {
    if (!dirent.isDirectory()) continue;
    const convId = dirent.name;
    const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    let stat;
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const cacheKey = `${dataDir}::${convId}`;
    seenKeys.add(cacheKey);
    const cached = transcriptCache.get(cacheKey);
    let parsed;
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      parsed = cached;
    } else {
      try {
        const result = parseTranscriptFile(transcriptPath, convId);
        parsed = { mtimeMs: stat.mtimeMs, size: stat.size, ...result };
        transcriptCache.set(cacheKey, parsed);
      } catch {
        continue;
      }
    }
    entries.push({
      conversationId: convId,
      mtimeMs: parsed.mtimeMs,
      fallbackTitle: parsed.fallbackTitle,
      events: parsed.events,
    });
  }

  const prefix = `${dataDir}::`;
  for (const key of transcriptCache.keys()) {
    if (key.startsWith(prefix) && !seenKeys.has(key)) {
      transcriptCache.delete(key);
    }
  }

  return entries;
}

function computeCacheHitRate(inputTokens, cacheReadTokens) {
  const denom = inputTokens + cacheReadTokens;
  return denom > 0 ? cacheReadTokens / denom : 0;
}

function resolveRangeWindow(range, nowMs, formatter) {
  const todayYmd = formatLocalDate(nowMs, formatter);
  if (range === 'today') {
    return { startYmd: todayYmd, endYmd: todayYmd, zeroFill: true };
  }
  if (range === '7d') {
    return { startYmd: addCalendarDays(todayYmd, -6), endYmd: todayYmd, zeroFill: true };
  }
  if (range === '30d') {
    return { startYmd: addCalendarDays(todayYmd, -29), endYmd: todayYmd, zeroFill: true };
  }
  return { startYmd: null, endYmd: todayYmd, zeroFill: false };
}

function gatherAllSources(options, timeZone) {
  const dataDir = getDataDir(options.dataDir);
  const config = loadSyncConfig(options.pluginDataDir, dataDir, options.syncDir);
  const localTranscripts = scanTranscripts(dataDir);
  const metadata = loadConversationMetadata(dataDir);

  let syncError = null;
  let lastExportedAt = config.lastExportedAt;
  let warningCount = 0;

  if (config.syncDir && (config.autoSync || options.forceSync)) {
    const exp = writeLocalSnapshot(config, localTranscripts, metadata, {
      force: Boolean(options.forceSync),
      timeZone,
    });
    if (exp.exportedAt) lastExportedAt = exp.exportedAt;
    if (exp.error) syncError = exp.error;
  }

  const remoteResult = config.syncDir ? readRemoteSnapshots(config) : { devices: [], warningCount: 0, error: null };
  if (remoteResult.error && !syncError) syncError = remoteResult.error;
  warningCount = remoteResult.warningCount || 0;

  const availableDevices = [
    {
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      platform: config.platform,
      isLocal: true,
      lastSyncedAt: lastExportedAt,
    },
    ...remoteResult.devices.map((d) => ({
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      platform: d.platform,
      isLocal: false,
      lastSyncedAt: d.exportedAt,
    })),
  ];

  const items = [];
  for (const t of localTranscripts) {
    const meta = metadata.get(t.conversationId);
    items.push({
      conversationId: t.conversationId,
      title: (meta && meta.title) || t.fallbackTitle || t.conversationId.slice(0, 8),
      workspace: (meta && meta.workspace) || 'No Workspace',
      isSubagent: Boolean(meta && meta.isSubagent),
      parentConversationId: (meta && meta.parentConversationId) || null,
      mtimeMs: t.mtimeMs,
      events: t.events,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      platform: config.platform,
      isLocal: true,
      lastSyncedAt: lastExportedAt,
    });
  }

  for (const dev of remoteResult.devices) {
    for (const c of dev.conversations) {
      items.push({
        conversationId: c.conversationId,
        title: c.title,
        workspace: c.workspace,
        isSubagent: c.isSubagent,
        parentConversationId: c.parentConversationId,
        mtimeMs: c.mtimeMs,
        events: c.events,
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        platform: dev.platform,
        isLocal: false,
        lastSyncedAt: dev.exportedAt,
      });
    }
  }

  const syncStatus = {
    enabled: Boolean(config.syncDir),
    syncDir: config.syncDir || '',
    syncDirFromEnv: config.syncDirFromEnv,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    platform: config.platform,
    redactTitles: config.redactTitles,
    autoSync: config.autoSync,
    lastExportedAt,
    remoteDeviceCount: remoteResult.devices.length,
    warningCount,
    error: syncError,
    suggestedDirs: suggestSyncDirs(),
    sshPeer: getSshSyncStatus(config),
  };

  return {
    localFileCount: localTranscripts.length,
    items,
    availableDevices,
    syncStatus,
    config,
  };
}

export function exportLocalSnapshotOnly(options = {}) {
  const timeZone = resolveTimeZone(options.timeZone);
  const dataDir = getDataDir(options.dataDir);
  const config = loadSyncConfig(options.pluginDataDir, dataDir, options.syncDir);
  if (!config.syncDir) {
    return {
      ok: false,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      error: 'No syncDir configured. Pass --sync-dir=<path> or configure syncDir in config.json.',
    };
  }
  const localTranscripts = scanTranscripts(dataDir);
  const metadata = loadConversationMetadata(dataDir);
  const exp = writeLocalSnapshot(config, localTranscripts, metadata, {
    force: true,
    timeZone,
  });
  if (exp.error) {
    return {
      ok: false,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      error: exp.error,
    };
  }
  let totalTokens = 0;
  for (const item of localTranscripts) {
    for (const ev of item.events) {
      totalTokens += ev.totalTokens;
    }
  }
  return {
    ok: true,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    platform: config.platform,
    filePath: exp.filePath,
    fileName: exp.filePath ? path.basename(exp.filePath) : `device-${config.deviceId}.json`,
    conversationCount: exp.conversationCount ?? localTranscripts.length,
    totalTokens,
    exportedAt: exp.exportedAt,
  };
}

export function getUsageReport(options = {}) {
  const timeZone = resolveTimeZone(options.timeZone);
  const formatter = getDateFormatter(timeZone);
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();

  const range = ['today', '7d', '30d', 'all'].includes(options.range) ? options.range : '30d';
  const deviceFilter = options.device && options.device !== 'all' ? String(options.device) : 'all';
  const modelFilter = options.model && options.model !== 'all' ? String(options.model) : 'all';
  const workspaceFilter = options.workspace && options.workspace !== 'all' ? String(options.workspace) : 'all';
  const includeSubagents = options.includeSubagents !== false;
  const includeCheckpoints = options.includeCheckpoints !== false;
  const searchQuery = typeof options.search === 'string' ? options.search.trim().toLowerCase() : '';
  const sortBy = ['total', 'input', 'output', 'peakContext', 'lastActive'].includes(options.sortBy)
    ? options.sortBy
    : 'total';
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), MAX_LIMIT) : 100;

  const { startYmd, endYmd, zeroFill } = resolveRangeWindow(range, nowMs, formatter);
  const { localFileCount, items, availableDevices, syncStatus } = gatherAllSources(options, timeZone);

  const availableModelSet = new Set();
  const availableWorkspaceSet = new Set();

  let totalTokens = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalTurns = 0;
  let globalPeakContext = 0;

  const dailyMap = new Map();
  if (zeroFill && startYmd && endYmd) {
    let cursor = startYmd;
    let safety = 0;
    while (cursor <= endYmd && safety < 400) {
      dailyMap.set(cursor, {
        date: cursor,
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        turns: 0,
        convSet: new Set(),
      });
      if (cursor === endYmd) break;
      cursor = addCalendarDays(cursor, 1);
      safety++;
    }
  }

  const modelMap = new Map();
  const workspaceMap = new Map();
  const deviceMap = new Map();
  const conversations = [];

  for (const item of items) {
    const convKey = `${item.deviceId}::${item.conversationId}`;
    availableWorkspaceSet.add(item.workspace);
    for (const ev of item.events) {
      availableModelSet.add(ev.model);
    }

    if (deviceFilter !== 'all' && item.deviceId !== deviceFilter) continue;
    if (!includeSubagents && item.isSubagent) continue;
    if (workspaceFilter !== 'all' && item.workspace !== workspaceFilter) continue;

    const matchedEvents = [];
    for (const ev of item.events) {
      if (!includeCheckpoints && ev.type === 'CHECKPOINT') continue;
      if (modelFilter !== 'all' && ev.model !== modelFilter) continue;

      const eventYmd = ev.timestampMs !== null ? formatLocalDate(ev.timestampMs, formatter) : null;
      if (startYmd) {
        if (!eventYmd || eventYmd < startYmd || (endYmd && eventYmd > endYmd)) {
          continue;
        }
      }
      matchedEvents.push({ ev, eventYmd });
    }

    if (matchedEvents.length === 0) continue;

    if (searchQuery) {
      const modelHit = matchedEvents.some(({ ev }) => {
        return (
          ev.model.toLowerCase().includes(searchQuery) ||
          getModelDisplayName(ev.model).toLowerCase().includes(searchQuery)
        );
      });
      const textHit =
        item.title.toLowerCase().includes(searchQuery) ||
        item.conversationId.toLowerCase().includes(searchQuery) ||
        item.workspace.toLowerCase().includes(searchQuery) ||
        item.deviceName.toLowerCase().includes(searchQuery) ||
        modelHit;
      if (!textHit) continue;
    }

    let cTotal = 0;
    let cInput = 0;
    let cCache = 0;
    let cOutput = 0;
    let cPeak = 0;
    let firstTs = Infinity;
    let lastTs = -Infinity;
    let firstIso = null;
    let lastIso = null;
    const convModelTotals = new Map();

    for (const { ev, eventYmd } of matchedEvents) {
      cTotal += ev.totalTokens;
      cInput += ev.inputTokens;
      cCache += ev.cacheReadTokens;
      cOutput += ev.outputTokens;
      if (ev.promptTokens > cPeak) cPeak = ev.promptTokens;
      if (ev.promptTokens > globalPeakContext) globalPeakContext = ev.promptTokens;

      if (ev.timestampMs !== null) {
        if (ev.timestampMs < firstTs) {
          firstTs = ev.timestampMs;
          firstIso = ev.createdAt;
        }
        if (ev.timestampMs > lastTs) {
          lastTs = ev.timestampMs;
          lastIso = ev.createdAt;
        }
      }

      convModelTotals.set(ev.model, (convModelTotals.get(ev.model) || 0) + ev.totalTokens);

      if (eventYmd) {
        let dayBucket = dailyMap.get(eventYmd);
        if (!dayBucket) {
          dayBucket = {
            date: eventYmd,
            totalTokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            turns: 0,
            convSet: new Set(),
          };
          dailyMap.set(eventYmd, dayBucket);
        }
        dayBucket.totalTokens += ev.totalTokens;
        dayBucket.inputTokens += ev.inputTokens;
        dayBucket.cacheReadTokens += ev.cacheReadTokens;
        dayBucket.outputTokens += ev.outputTokens;
        dayBucket.turns += 1;
        dayBucket.convSet.add(convKey);
      }

      let mBucket = modelMap.get(ev.model);
      if (!mBucket) {
        mBucket = {
          model: ev.model,
          totalTokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          turns: 0,
          convSet: new Set(),
        };
        modelMap.set(ev.model, mBucket);
      }
      mBucket.totalTokens += ev.totalTokens;
      mBucket.inputTokens += ev.inputTokens;
      mBucket.cacheReadTokens += ev.cacheReadTokens;
      mBucket.outputTokens += ev.outputTokens;
      mBucket.turns += 1;
      mBucket.convSet.add(convKey);

      let wBucket = workspaceMap.get(item.workspace);
      if (!wBucket) {
        wBucket = {
          workspace: item.workspace,
          totalTokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          turns: 0,
          convSet: new Set(),
        };
        workspaceMap.set(item.workspace, wBucket);
      }
      wBucket.totalTokens += ev.totalTokens;
      wBucket.inputTokens += ev.inputTokens;
      wBucket.cacheReadTokens += ev.cacheReadTokens;
      wBucket.outputTokens += ev.outputTokens;
      wBucket.turns += 1;
      wBucket.convSet.add(convKey);

      let dBucket = deviceMap.get(item.deviceId);
      if (!dBucket) {
        dBucket = {
          deviceId: item.deviceId,
          deviceName: item.deviceName,
          platform: item.platform,
          isLocal: item.isLocal,
          lastSyncedAt: item.lastSyncedAt,
          totalTokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          turns: 0,
          convSet: new Set(),
        };
        deviceMap.set(item.deviceId, dBucket);
      }
      dBucket.totalTokens += ev.totalTokens;
      dBucket.inputTokens += ev.inputTokens;
      dBucket.cacheReadTokens += ev.cacheReadTokens;
      dBucket.outputTokens += ev.outputTokens;
      dBucket.turns += 1;
      dBucket.convSet.add(convKey);
    }

    totalTokens += cTotal;
    totalInputTokens += cInput;
    totalCacheReadTokens += cCache;
    totalOutputTokens += cOutput;
    totalTurns += matchedEvents.length;

    const sortedModels = Array.from(convModelTotals.entries()).sort((a, b) => b[1] - a[1]);
    const primaryModel = sortedModels[0]?.[0] || 'unknown';

    conversations.push({
      conversationId: item.conversationId,
      deviceId: item.deviceId,
      deviceName: item.deviceName,
      platform: item.platform,
      isLocal: item.isLocal,
      title: item.title,
      workspace: item.workspace,
      isSubagent: item.isSubagent,
      parentConversationId: item.parentConversationId,
      primaryModel,
      primaryModelName: getModelDisplayName(primaryModel),
      models: sortedModels.map(([m]) => m),
      totalTokens: cTotal,
      inputTokens: cInput,
      cacheReadTokens: cCache,
      outputTokens: cOutput,
      cacheHitRate: computeCacheHitRate(cInput, cCache),
      turns: matchedEvents.length,
      peakContextTokens: cPeak,
      firstActiveAt: firstIso,
      lastActiveAt: lastIso || new Date(item.mtimeMs).toISOString(),
      _lastActiveMs: Number.isFinite(lastTs) ? lastTs : item.mtimeMs,
    });
  }

  conversations.sort((a, b) => {
    switch (sortBy) {
      case 'input':
        return b.inputTokens - a.inputTokens || b.totalTokens - a.totalTokens;
      case 'output':
        return b.outputTokens - a.outputTokens || b.totalTokens - a.totalTokens;
      case 'peakContext':
        return b.peakContextTokens - a.peakContextTokens || b.totalTokens - a.totalTokens;
      case 'lastActive':
        return b._lastActiveMs - a._lastActiveMs;
      case 'total':
      default:
        return b.totalTokens - a.totalTokens;
    }
  });

  const over150kConversations = conversations.filter((c) => c.peakContextTokens >= CONTEXT_WARN_THRESHOLD).length;
  const over300kConversations = conversations.filter((c) => c.peakContextTokens >= CONTEXT_HIGH_THRESHOLD).length;
  const trimmedConversations = conversations.slice(0, limit).map(({ _lastActiveMs, ...rest }) => rest);

  const daily = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      totalTokens: d.totalTokens,
      inputTokens: d.inputTokens,
      cacheReadTokens: d.cacheReadTokens,
      outputTokens: d.outputTokens,
      turns: d.turns,
      conversations: d.convSet.size,
    }));

  const activeDays = daily.filter((d) => d.turns > 0).length;

  const byModel = Array.from(modelMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((m) => ({
      model: m.model,
      displayName: getModelDisplayName(m.model),
      totalTokens: m.totalTokens,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      outputTokens: m.outputTokens,
      cacheHitRate: computeCacheHitRate(m.inputTokens, m.cacheReadTokens),
      turns: m.turns,
      conversations: m.convSet.size,
      share: totalTokens > 0 ? m.totalTokens / totalTokens : 0,
    }));

  const byWorkspace = Array.from(workspaceMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((w) => ({
      workspace: w.workspace,
      totalTokens: w.totalTokens,
      inputTokens: w.inputTokens,
      cacheReadTokens: w.cacheReadTokens,
      outputTokens: w.outputTokens,
      turns: w.turns,
      conversations: w.convSet.size,
    }));

  const byDevice = Array.from(deviceMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((d) => ({
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      platform: d.platform,
      isLocal: d.isLocal,
      lastSyncedAt: d.lastSyncedAt,
      totalTokens: d.totalTokens,
      inputTokens: d.inputTokens,
      cacheReadTokens: d.cacheReadTokens,
      outputTokens: d.outputTokens,
      cacheHitRate: computeCacheHitRate(d.inputTokens, d.cacheReadTokens),
      turns: d.turns,
      conversations: d.convSet.size,
      share: totalTokens > 0 ? d.totalTokens / totalTokens : 0,
    }));

  const availableModels = Array.from(availableModelSet)
    .sort((a, b) => getModelDisplayName(a).localeCompare(getModelDisplayName(b)))
    .map((model) => ({ model, displayName: getModelDisplayName(model) }));

  const availableWorkspaces = Array.from(availableWorkspaceSet).sort((a, b) => a.localeCompare(b));

  return {
    filters: {
      range,
      device: deviceFilter,
      model: modelFilter,
      workspace: workspaceFilter,
      includeSubagents,
      includeCheckpoints,
      search: searchQuery,
      sortBy,
      limit,
    },
    timeZone,
    generatedAt: new Date(nowMs).toISOString(),
    totalFilesScanned: localFileCount,
    totalConversationsScanned: items.length,
    syncStatus,
    summary: {
      totalTokens,
      inputTokens: totalInputTokens,
      cacheReadTokens: totalCacheReadTokens,
      outputTokens: totalOutputTokens,
      promptTokens: totalInputTokens + totalCacheReadTokens,
      cacheHitRate: computeCacheHitRate(totalInputTokens, totalCacheReadTokens),
      turnCount: totalTurns,
      conversationCount: conversations.length,
      activeDays,
      peakContextTokens: globalPeakContext,
      over150kConversations,
      over300kConversations,
    },
    daily,
    byModel,
    byWorkspace,
    byDevice,
    conversations: trimmedConversations,
    availableModels,
    availableWorkspaces,
    availableDevices,
  };
}

export function getConversationDetail(conversationId = 'latest', options = {}) {
  const timeZone = resolveTimeZone(options.timeZone);
  const { items } = gatherAllSources({ ...options, forceSync: false }, timeZone);

  if (items.length === 0) {
    return {
      found: false,
      error: 'No Antigravity transcript logs found.',
    };
  }

  let target = null;
  const query = typeof conversationId === 'string' && conversationId.trim() ? conversationId.trim() : 'latest';
  const requestedDeviceId = typeof options.deviceId === 'string' && options.deviceId.trim() ? options.deviceId.trim() : null;

  const scoped = requestedDeviceId ? items.filter((it) => it.deviceId === requestedDeviceId) : items;
  const ordered = [
    ...scoped.filter((it) => it.isLocal),
    ...scoped.filter((it) => !it.isLocal),
  ];

  if (query === 'latest') {
    const withEvents = [...ordered]
      .filter((t) => t.events.length > 0)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    target = withEvents[0] || [...ordered].sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  } else {
    target =
      ordered.find((t) => t.conversationId === query) ||
      ordered.find((t) => t.conversationId.startsWith(query));
  }

  if (!target) {
    return {
      found: false,
      conversationId: query,
      error: `Conversation not found: ${query}`,
    };
  }

  let totalTokens = 0;
  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let peakContextTokens = 0;
  let checkpointCount = 0;
  const modelMap = new Map();

  for (const ev of target.events) {
    totalTokens += ev.totalTokens;
    totalInput += ev.inputTokens;
    totalCache += ev.cacheReadTokens;
    totalOutput += ev.outputTokens;
    if (ev.promptTokens > peakContextTokens) peakContextTokens = ev.promptTokens;
    if (ev.type === 'CHECKPOINT') checkpointCount++;

    let bucket = modelMap.get(ev.model);
    if (!bucket) {
      bucket = {
        model: ev.model,
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        turns: 0,
      };
      modelMap.set(ev.model, bucket);
    }
    bucket.totalTokens += ev.totalTokens;
    bucket.inputTokens += ev.inputTokens;
    bucket.cacheReadTokens += ev.cacheReadTokens;
    bucket.outputTokens += ev.outputTokens;
    bucket.turns += 1;
  }

  const byModel = Array.from(modelMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((m) => ({
      ...m,
      displayName: getModelDisplayName(m.model),
      cacheHitRate: computeCacheHitRate(m.inputTokens, m.cacheReadTokens),
      share: totalTokens > 0 ? m.totalTokens / totalTokens : 0,
    }));

  const totalTurns = target.events.length;
  const sliced = totalTurns > MAX_DETAIL_TURNS ? target.events.slice(-MAX_DETAIL_TURNS) : target.events;

  const turns = sliced.map((ev) => ({
    stepIndex: ev.stepIndex,
    createdAt: ev.createdAt,
    type: ev.type,
    model: ev.model,
    displayName: getModelDisplayName(ev.model),
    inputTokens: ev.inputTokens,
    cacheReadTokens: ev.cacheReadTokens,
    outputTokens: ev.outputTokens,
    promptTokens: ev.promptTokens,
    totalTokens: ev.totalTokens,
    cacheHitRate: computeCacheHitRate(ev.inputTokens, ev.cacheReadTokens),
  }));

  const firstActiveAt = target.events.find((e) => e.createdAt)?.createdAt || null;
  const lastActiveAt =
    [...target.events].reverse().find((e) => e.createdAt)?.createdAt ||
    new Date(target.mtimeMs).toISOString();

  return {
    found: true,
    conversationId: target.conversationId,
    deviceId: target.deviceId,
    deviceName: target.deviceName,
    platform: target.platform,
    isLocal: target.isLocal,
    title: target.title,
    workspace: target.workspace,
    isSubagent: target.isSubagent,
    parentConversationId: target.parentConversationId,
    totalTurns,
    truncatedTurns: totalTurns > MAX_DETAIL_TURNS,
    checkpointCount,
    summary: {
      totalTokens,
      inputTokens: totalInput,
      cacheReadTokens: totalCache,
      outputTokens: totalOutput,
      promptTokens: totalInput + totalCache,
      cacheHitRate: computeCacheHitRate(totalInput, totalCache),
      peakContextTokens,
      firstActiveAt,
      lastActiveAt,
    },
    byModel,
    turns,
  };
}
