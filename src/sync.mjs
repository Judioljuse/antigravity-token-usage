import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SCHEMA_VERSION = 1;
const CONFIG_FILENAME = 'config.json';
const SNAPSHOT_PREFIX = 'device-';
const SNAPSHOT_SUFFIX = '.json';

/** @type {Map<string, { mtimeMs: number, size: number, snapshot: object }>} */
const remoteSnapshotCache = new Map();
/** @type {Map<string, { signature: string, exportedAt: string, filePath: string }>} */
const localExportState = new Map();
/** @type {{ inFlightPromise: Promise<object> | null, lastAttemptMs: number, lastSuccessAt: string | null, lastError: string | null }} */
const sshSyncState = {
  inFlightPromise: null,
  lastAttemptMs: 0,
  lastSuccessAt: null,
  lastError: null,
};

export function clearSyncCache() {
  remoteSnapshotCache.clear();
  localExportState.clear();
  sshSyncState.inFlightPromise = null;
  sshSyncState.lastAttemptMs = 0;
  sshSyncState.lastSuccessAt = null;
  sshSyncState.lastError = null;
}

export function invalidateRemoteSnapshotPath(filePath) {
  remoteSnapshotCache.delete(filePath);
}

export function resolvePluginDataDir(overrideDir) {
  if (overrideDir && typeof overrideDir === 'string' && overrideDir.trim()) {
    return expandHomePath(overrideDir);
  }
  if (process.env.TOKEN_USAGE_PLUGIN_DATA && process.env.TOKEN_USAGE_PLUGIN_DATA.trim()) {
    return expandHomePath(process.env.TOKEN_USAGE_PLUGIN_DATA);
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'token-usage');
}

export function expandHomePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function sanitizeId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.slice(0, 48);
}

export function getPlatformLabel(platform) {
  switch (platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return platform || 'Unknown';
  }
}

export function getDefaultDeviceName() {
  const host = (os.hostname() || 'host').replace(/\.local$/i, '').trim() || 'host';
  return `${getPlatformLabel(process.platform)} (${host})`;
}

export function getStableDeviceId(dataDir, storedId) {
  const instPath = path.join(dataDir, 'installation_id');
  try {
    if (fs.existsSync(instPath)) {
      const content = sanitizeId(fs.readFileSync(instPath, 'utf8'));
      if (content) return content;
    }
  } catch {
    // ignore read failure
  }
  const safeStored = sanitizeId(storedId);
  if (safeStored) return safeStored;
  return sanitizeId(crypto.randomUUID());
}

export function suggestSyncDirs() {
  const home = os.homedir();
  const candidates = [];
  const addIfExists = (base) => {
    if (!base || typeof base !== 'string') return;
    try {
      if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
        candidates.push(path.join(base, 'AntigravityTokenUsage'));
      }
    } catch {
      // ignore inaccessible directories
    }
  };

  // macOS iCloud Drive
  addIfExists(path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'));

  // macOS CloudStorage (OneDrive, Google Drive, Dropbox, etc.)
  const cloudStorage = path.join(home, 'Library', 'CloudStorage');
  try {
    if (fs.existsSync(cloudStorage)) {
      for (const entry of fs.readdirSync(cloudStorage, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          candidates.push(path.join(cloudStorage, entry.name, 'AntigravityTokenUsage'));
        }
      }
    }
  } catch {
    // ignore
  }

  // Windows & cross-platform env / home cloud roots
  addIfExists(process.env.OneDrive);
  addIfExists(process.env.OneDriveCommercial);
  addIfExists(path.join(home, 'OneDrive'));
  addIfExists(path.join(home, 'Dropbox'));
  addIfExists(path.join(home, 'Syncthing'));

  // Deduplicate preserving order and cap at 5
  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    const norm = path.normalize(dir);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
    if (out.length >= 5) break;
  }
  return out;
}

function getConfigPath(pluginDataDir) {
  return path.join(pluginDataDir, CONFIG_FILENAME);
}

function readRawConfig(pluginDataDir) {
  const cfgPath = getConfigPath(pluginDataDir);
  try {
    if (!fs.existsSync(cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeSshPeer(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  if (!host) return null;
  const platform = typeof raw.platform === 'string' && raw.platform.trim() ? raw.platform.trim() : 'win32';
  const minIntervalSec = Math.max(30, Math.min(86400, Number(raw.minIntervalSec) || 300));
  return {
    host,
    platform,
    remotePluginRoot: typeof raw.remotePluginRoot === 'string' ? raw.remotePluginRoot.trim() : '',
    remotePluginData: typeof raw.remotePluginData === 'string' ? raw.remotePluginData.trim() : '',
    remoteSyncDir: typeof raw.remoteSyncDir === 'string' ? raw.remoteSyncDir.trim() : '',
    enabled: raw.enabled !== false,
    minIntervalSec,
  };
}

export function loadSyncConfig(pluginDataDir, dataDir, syncDirOverride) {
  const resolvedPluginDir = resolvePluginDataDir(pluginDataDir);
  const raw = readRawConfig(resolvedPluginDir);
  const deviceId = getStableDeviceId(dataDir, raw.deviceId);
  const deviceName =
    typeof raw.deviceName === 'string' && raw.deviceName.trim()
      ? raw.deviceName.trim()
      : getDefaultDeviceName();

  const envSyncDir =
    typeof process.env.TOKEN_USAGE_SYNC_DIR === 'string' && process.env.TOKEN_USAGE_SYNC_DIR.trim()
      ? expandHomePath(process.env.TOKEN_USAGE_SYNC_DIR)
      : '';

  const overrideSyncDir =
    typeof syncDirOverride === 'string' && syncDirOverride.trim()
      ? expandHomePath(syncDirOverride)
      : '';

  const storedSyncDir =
    typeof raw.syncDir === 'string' && raw.syncDir.trim() ? expandHomePath(raw.syncDir) : '';

  const effectiveSyncDir = overrideSyncDir || envSyncDir || storedSyncDir;
  const sshPeer = normalizeSshPeer(raw.sshPeer);
  const lastSshSyncAt = typeof raw.lastSshSyncAt === 'string' ? raw.lastSshSyncAt : null;

  return {
    pluginDataDir: resolvedPluginDir,
    deviceId,
    deviceName,
    platform: process.platform,
    syncDir: effectiveSyncDir,
    syncDirFromEnv: Boolean(!overrideSyncDir && envSyncDir),
    redactTitles: Boolean(raw.redactTitles),
    autoSync: raw.autoSync !== false,
    lastExportedAt: typeof raw.lastExportedAt === 'string' ? raw.lastExportedAt : null,
    sshPeer,
    lastSshSyncAt,
  };
}

function writeFileSafe(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch {
    // Cloud sync folders (especially OneDrive on Windows) can lock rename targets
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    fs.writeFileSync(targetPath, content, 'utf8');
  }
}

export function saveSyncConfig(pluginDataDir, dataDir, patch = {}) {
  const resolvedPluginDir = resolvePluginDataDir(pluginDataDir);
  const existing = readRawConfig(resolvedPluginDir);
  const current = loadSyncConfig(resolvedPluginDir, dataDir);

  let nextSyncDir = typeof existing.syncDir === 'string' ? existing.syncDir : '';
  if (patch.syncDir !== undefined) {
    const expanded = expandHomePath(String(patch.syncDir || ''));
    if (expanded) {
      try {
        fs.mkdirSync(expanded, { recursive: true });
        const stat = fs.statSync(expanded);
        if (!stat.isDirectory()) {
          return {
            ok: false,
            error: `同步路径不是文件夹: ${expanded}`,
            config: current,
          };
        }
      } catch (err) {
        return {
          ok: false,
          error: `无法创建或访问同步目录 (${expanded}): ${err instanceof Error ? err.message : String(err)}`,
          config: current,
        };
      }
    }
    nextSyncDir = expanded;
  }

  const nextDeviceName =
    patch.deviceName !== undefined && String(patch.deviceName).trim()
      ? String(patch.deviceName).trim().slice(0, 64)
      : current.deviceName;

  const nextRedactTitles =
    patch.redactTitles !== undefined ? Boolean(patch.redactTitles) : current.redactTitles;

  const nextAutoSync =
    patch.autoSync !== undefined ? Boolean(patch.autoSync) : current.autoSync;

  let nextSshPeer = existing.sshPeer ? normalizeSshPeer(existing.sshPeer) : null;
  if (patch.sshPeer === null) {
    nextSshPeer = null;
  } else if (patch.sshPeer && typeof patch.sshPeer === 'object') {
    nextSshPeer = normalizeSshPeer({ ...(nextSshPeer || {}), ...patch.sshPeer });
  }

  const nextRaw = {
    ...existing,
    deviceId: current.deviceId,
    deviceName: nextDeviceName,
    syncDir: nextSyncDir,
    redactTitles: nextRedactTitles,
    autoSync: nextAutoSync,
    sshPeer: nextSshPeer,
    updatedAt: new Date().toISOString(),
  };

  try {
    writeFileSafe(getConfigPath(resolvedPluginDir), JSON.stringify(nextRaw, null, 2) + '\n');
  } catch (err) {
    return {
      ok: false,
      error: `无法保存配置文件: ${err instanceof Error ? err.message : String(err)}`,
      config: current,
    };
  }

  // Force next snapshot export when settings change
  localExportState.delete(`${current.deviceId}::${nextSyncDir}`);

  const updatedConfig = loadSyncConfig(resolvedPluginDir, dataDir);
  return {
    ok: true,
    config: updatedConfig,
  };
}

export function writeLocalSnapshot(config, localEntries, metadata, options = {}) {
  if (!config || !config.syncDir) {
    return { written: false, skipped: true, exportedAt: config?.lastExportedAt || null };
  }

  const syncDir = config.syncDir;
  const filePath = path.join(syncDir, `${SNAPSHOT_PREFIX}${config.deviceId}${SNAPSHOT_SUFFIX}`);

  let totalEvents = 0;
  let maxMtimeMs = 0;
  for (const item of localEntries) {
    totalEvents += item.events.length;
    if (item.mtimeMs > maxMtimeMs) maxMtimeMs = item.mtimeMs;
  }

  const signature = `${localEntries.length}:${totalEvents}:${Math.round(maxMtimeMs)}:${config.deviceName}:${config.redactTitles ? 1 : 0}`;
  const stateKey = `${config.deviceId}::${syncDir}`;
  const prev = localExportState.get(stateKey);

  if (!options.force && prev && prev.signature === signature && fs.existsSync(filePath)) {
    return {
      written: false,
      skipped: true,
      filePath,
      exportedAt: prev.exportedAt,
    };
  }

  const exportedAt = new Date().toISOString();
  const timeZone = options.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  const conversations = [];
  for (const item of localEntries) {
    if (!item.events || item.events.length === 0) continue;
    const convId = item.conversationId;
    const meta = metadata.get(convId);
    const rawTitle = (meta && meta.title) || item.fallbackTitle || convId.slice(0, 8);
    const title = config.redactTitles ? `Session ${convId.slice(0, 8)}` : rawTitle;
    const workspace = (meta && meta.workspace) || 'No Workspace';
    const isSubagent = Boolean(meta && meta.isSubagent);
    const parentConversationId = (meta && meta.parentConversationId) || null;

    // Strictly numeric tuples + safe metadata: zero prompt, thinking, or tool payload text.
    const events = item.events.map((ev) => ({
      s: ev.stepIndex,
      t: ev.type,
      m: ev.model,
      at: ev.createdAt,
      i: ev.inputTokens,
      c: ev.cacheReadTokens,
      o: ev.outputTokens,
    }));

    conversations.push({
      conversationId: convId,
      title,
      workspace,
      isSubagent,
      parentConversationId,
      mtimeMs: item.mtimeMs,
      events,
    });
  }

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    platform: config.platform || process.platform,
    hostname: os.hostname(),
    exportedAt,
    timeZone,
    redactTitles: Boolean(config.redactTitles),
    conversations,
  };

  try {
    writeFileSafe(filePath, JSON.stringify(payload));
    localExportState.set(stateKey, { signature, exportedAt, filePath });

    // Record lastExportedAt best-effort in plugin config.json
    try {
      const existing = readRawConfig(config.pluginDataDir);
      writeFileSafe(
        getConfigPath(config.pluginDataDir),
        JSON.stringify({ ...existing, deviceId: config.deviceId, lastExportedAt: exportedAt }, null, 2) + '\n'
      );
    } catch {
      // ignore metadata timestamp update errors
    }

    return {
      written: true,
      skipped: false,
      filePath,
      exportedAt,
      conversationCount: conversations.length,
    };
  } catch (err) {
    return {
      written: false,
      skipped: false,
      error: `写入同步快照失败: ${err instanceof Error ? err.message : String(err)}`,
      exportedAt: prev?.exportedAt || config.lastExportedAt || null,
    };
  }
}

function expandEventTuple(raw, idx) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = Math.max(0, Math.floor(Number(raw.i) || 0));
  const cacheReadTokens = Math.max(0, Math.floor(Number(raw.c) || 0));
  const outputTokens = Math.max(0, Math.floor(Number(raw.o) || 0));
  const type = typeof raw.t === 'string' && raw.t ? raw.t : 'PLANNER_RESPONSE';
  let model = typeof raw.m === 'string' && raw.m.trim() ? raw.m.trim() : '';
  if (!model) model = type === 'CHECKPOINT' ? 'checkpoint-summary' : 'unknown';
  const createdAt = typeof raw.at === 'string' ? raw.at : null;
  const parsedTs = createdAt ? Date.parse(createdAt) : NaN;
  const timestampMs = Number.isFinite(parsedTs) ? parsedTs : null;
  const promptTokens = inputTokens + cacheReadTokens;

  return {
    stepIndex: typeof raw.s === 'number' ? raw.s : idx,
    type,
    model,
    createdAt,
    timestampMs,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    promptTokens,
    totalTokens: promptTokens + outputTokens,
  };
}

export function readRemoteSnapshots(config) {
  if (!config || !config.syncDir) {
    return { devices: [], warningCount: 0, error: null };
  }

  const syncDir = config.syncDir;
  if (!fs.existsSync(syncDir)) {
    return { devices: [], warningCount: 0, error: `同步目录不存在: ${syncDir}` };
  }

  let dirEntries;
  try {
    dirEntries = fs.readdirSync(syncDir, { withFileTypes: true });
  } catch (err) {
    return {
      devices: [],
      warningCount: 0,
      error: `无法读取同步目录: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const selfFile = `${SNAPSHOT_PREFIX}${config.deviceId}${SNAPSHOT_SUFFIX}`;
  const seenPaths = new Set();
  const devices = [];
  let warningCount = 0;

  for (const dirent of dirEntries) {
    if (!dirent.isFile()) continue;
    const name = dirent.name;
    if (!name.startsWith(SNAPSHOT_PREFIX) || !name.endsWith(SNAPSHOT_SUFFIX)) continue;
    if (name === selfFile || name.includes('.tmp')) continue;

    const fullPath = path.join(syncDir, name);
    seenPaths.add(fullPath);

    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      warningCount++;
      continue;
    }

    const cached = remoteSnapshotCache.get(fullPath);
    let snapshot;
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      snapshot = cached.snapshot;
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        if (
          !parsed ||
          parsed.schemaVersion !== SCHEMA_VERSION ||
          typeof parsed.deviceId !== 'string' ||
          !parsed.deviceId.trim() ||
          !Array.isArray(parsed.conversations)
        ) {
          warningCount++;
          continue;
        }
        // Ignore own snapshot even if renamed
        if (parsed.deviceId === config.deviceId) {
          continue;
        }
        const conversations = [];
        for (const c of parsed.conversations) {
          if (!c || typeof c !== 'object' || typeof c.conversationId !== 'string') continue;
          const events = [];
          if (Array.isArray(c.events)) {
            for (let i = 0; i < c.events.length; i++) {
              const ev = expandEventTuple(c.events[i], i);
              if (ev) events.push(ev);
            }
          }
          conversations.push({
            conversationId: c.conversationId,
            title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : c.conversationId.slice(0, 8),
            workspace: typeof c.workspace === 'string' && c.workspace.trim() ? c.workspace.trim() : 'No Workspace',
            isSubagent: Boolean(c.isSubagent),
            parentConversationId: typeof c.parentConversationId === 'string' ? c.parentConversationId : null,
            mtimeMs: Number(c.mtimeMs) || stat.mtimeMs,
            events,
          });
        }
        snapshot = {
          deviceId: parsed.deviceId,
          deviceName:
            typeof parsed.deviceName === 'string' && parsed.deviceName.trim()
              ? parsed.deviceName.trim()
              : parsed.deviceId.slice(0, 8),
          platform: typeof parsed.platform === 'string' ? parsed.platform : 'unknown',
          exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : new Date(stat.mtimeMs).toISOString(),
          conversations,
        };
        remoteSnapshotCache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, snapshot });
      } catch {
        warningCount++;
        continue;
      }
    }

    if (snapshot.deviceId !== config.deviceId) {
      devices.push(snapshot);
    }
  }

  // Prune removed files under this syncDir
  for (const key of remoteSnapshotCache.keys()) {
    if (path.dirname(key) === syncDir && !seenPaths.has(key)) {
      remoteSnapshotCache.delete(key);
    }
  }

  return { devices, warningCount, error: null };
}

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function psSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

function toScpRemotePath(remotePath, platform) {
  if (platform === 'win32') {
    return String(remotePath).replace(/\\/g, '/');
  }
  return String(remotePath);
}

function joinRemotePath(dir, fileName, platform) {
  if (platform === 'win32') {
    return `${String(dir).replace(/[\\/]+$/, '')}\\${fileName}`;
  }
  return `${String(dir).replace(/\/+$/, '')}/${fileName}`;
}

function parseLastJsonLine(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        // continue scanning upwards
      }
    }
  }
  return null;
}

export function getSshSyncStatus(config) {
  if (!config || !config.sshPeer) return null;
  return {
    enabled: Boolean(config.sshPeer.enabled && config.sshPeer.host),
    host: config.sshPeer.host,
    platform: config.sshPeer.platform,
    minIntervalSec: config.sshPeer.minIntervalSec,
    lastSuccessAt: sshSyncState.lastSuccessAt || config.lastSshSyncAt || null,
    lastError: sshSyncState.lastError || null,
    inProgress: Boolean(sshSyncState.inFlightPromise),
  };
}

export async function syncWithSshPeer(config, localSnapshotPath, { force = false } = {}) {
  const peer = config?.sshPeer;
  if (!peer || !peer.enabled || !peer.host || !config?.syncDir) {
    return { ok: false, skipped: true };
  }

  if (sshSyncState.inFlightPromise) {
    return sshSyncState.inFlightPromise;
  }

  const now = Date.now();
  const minIntervalMs = (peer.minIntervalSec || 300) * 1000;
  if (!force && sshSyncState.lastAttemptMs > 0 && now - sshSyncState.lastAttemptMs < minIntervalMs) {
    return {
      ok: true,
      skipped: true,
      lastSuccessAt: sshSyncState.lastSuccessAt || config.lastSshSyncAt || null,
    };
  }

  sshSyncState.lastAttemptMs = now;
  const sshOpts = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-o', 'StrictHostKeyChecking=accept-new',
  ];

  const runPromise = (async () => {
    try {
      // 1. Ensure remote sync dir & execute remote --export-only
      let remoteCmdArgs;
      if (peer.platform === 'win32') {
        const psScript = [
          '$ErrorActionPreference = "Stop"',
          `$syncDir = ${psSingleQuote(peer.remoteSyncDir)}`,
          `$pluginRoot = ${psSingleQuote(peer.remotePluginRoot)}`,
          `$pluginData = ${psSingleQuote(peer.remotePluginData)}`,
          'if (-not (Test-Path $syncDir)) { New-Item -ItemType Directory -Path $syncDir -Force | Out-Null }',
          '$serverJs = Join-Path $pluginRoot "dist\\server.mjs"',
          '& node $serverJs --export-only "--data-dir=$pluginData" "--sync-dir=$syncDir"',
        ].join('\n');
        remoteCmdArgs = [...sshOpts, peer.host, 'powershell', '-NoProfile', '-EncodedCommand', encodePowerShell(psScript)];
      } else {
        const serverJs = joinRemotePath(peer.remotePluginRoot, 'dist/server.mjs', peer.platform);
        const remoteSh = `mkdir -p ${JSON.stringify(peer.remoteSyncDir)} && node ${JSON.stringify(serverJs)} --export-only --data-dir=${JSON.stringify(peer.remotePluginData)} --sync-dir=${JSON.stringify(peer.remoteSyncDir)}`;
        remoteCmdArgs = [...sshOpts, peer.host, remoteSh];
      }

      const { stdout } = await execFileAsync('ssh', remoteCmdArgs, {
        timeout: 20_000,
        maxBuffer: 4 * 1024 * 1024,
      });

      const remoteInfo = parseLastJsonLine(stdout);
      if (!remoteInfo || !remoteInfo.ok || !remoteInfo.fileName) {
        throw new Error(remoteInfo?.error || '远端 --export-only 未返回有效 JSON');
      }

      // 2. Push local snapshot -> remote sync dir (if present)
      if (localSnapshotPath && fs.existsSync(localSnapshotPath)) {
        const localFileName = path.basename(localSnapshotPath);
        const remoteDestPath = joinRemotePath(peer.remoteSyncDir, localFileName, peer.platform);
        await execFileAsync(
          'scp',
          ['-q', ...sshOpts, localSnapshotPath, `${peer.host}:${toScpRemotePath(remoteDestPath, peer.platform)}`],
          { timeout: 15_000 }
        );
      }

      // 3. Pull remote snapshot -> local syncDir atomically
      fs.mkdirSync(config.syncDir, { recursive: true });
      const remoteSrcPath = joinRemotePath(peer.remoteSyncDir, remoteInfo.fileName, peer.platform);
      const localTargetPath = path.join(config.syncDir, remoteInfo.fileName);
      const localTmpPath = `${localTargetPath}.${process.pid}.${Date.now()}.tmp`;

      try {
        await execFileAsync(
          'scp',
          ['-q', ...sshOpts, `${peer.host}:${toScpRemotePath(remoteSrcPath, peer.platform)}`, localTmpPath],
          { timeout: 15_000 }
        );
        const parsed = JSON.parse(fs.readFileSync(localTmpPath, 'utf8'));
        if (!parsed || parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.conversations)) {
          throw new Error('拉取到的远端快照格式无效');
        }
        try {
          fs.renameSync(localTmpPath, localTargetPath);
        } catch {
          fs.copyFileSync(localTmpPath, localTargetPath);
          fs.unlinkSync(localTmpPath);
        }
        invalidateRemoteSnapshotPath(localTargetPath);
      } catch (pullErr) {
        try {
          if (fs.existsSync(localTmpPath)) fs.unlinkSync(localTmpPath);
        } catch {
          // ignore cleanup failure
        }
        throw pullErr;
      }

      const syncedAt = new Date().toISOString();
      sshSyncState.lastSuccessAt = syncedAt;
      sshSyncState.lastError = null;

      try {
        const existing = readRawConfig(config.pluginDataDir);
        writeFileSafe(
          getConfigPath(config.pluginDataDir),
          JSON.stringify({ ...existing, deviceId: config.deviceId, lastSshSyncAt: syncedAt }, null, 2) + '\n'
        );
      } catch {
        // ignore metadata write errors
      }

      return {
        ok: true,
        skipped: false,
        lastSuccessAt: syncedAt,
        remoteFileName: remoteInfo.fileName,
        remoteDeviceName: remoteInfo.deviceName || peer.host,
        remoteConversationCount: remoteInfo.conversationCount,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sshSyncState.lastError = `SSH 同步 (${peer.host}) 失败: ${msg.split(/\r?\n/)[0]}`;
      return {
        ok: false,
        skipped: false,
        error: sshSyncState.lastError,
      };
    } finally {
      sshSyncState.inFlightPromise = null;
    }
  })();

  sshSyncState.inFlightPromise = runPromise;
  return runPromise;
}

export function triggerSshSyncIfDue(config, localSnapshotPath) {
  if (!config?.sshPeer?.enabled || !config?.sshPeer?.host || !config?.syncDir) {
    return;
  }
  void syncWithSshPeer(config, localSnapshotPath, { force: false }).catch(() => {
    // swallowed; error captured in sshSyncState.lastError
  });
}
