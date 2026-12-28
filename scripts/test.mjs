import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { clearCache, getConversationDetail, getUsageReport, parseWorkspaceName } from '../src/analytics.mjs';
import { saveSyncConfig } from '../src/sync.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const portableDir = path.join(rootDir, 'dist', 'token-usage-portable');

function writeTranscript(dataDir, convId, lines) {
  const logDir = path.join(dataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const filePath = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
  return filePath;
}

function runWorkspaceAndSyntheticTests() {
  console.log('[test] 1/4 Synthetic analytics & cross-platform workspace parsing...');

  // Cross-platform workspace URI tests
  assert.equal(parseWorkspaceName('["file:///Users/alice/%E5%B7%A5%E4%BD%9C/okr"]'), 'okr');
  assert.equal(parseWorkspaceName('["file:///C:/Users/alice/projects/demo-app"]'), 'demo-app');
  assert.equal(parseWorkspaceName('["file:///c%3A/Users/alice/work/my%20repo"]'), 'my repo');
  assert.equal(parseWorkspaceName('C:\\Users\\alice\\code\\winproj\\'), 'winproj');
  assert.equal(parseWorkspaceName(''), 'No Workspace');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-unit-'));
  const pluginDataDir = path.join(tmpDir, 'plugin-data');
  try {
    clearCache();
    writeTranscript(tmpDir, 'conv-alpha-1111', [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-27T17:00:00Z',
        content: '<USER_REQUEST>\n  <b>Analyze</b>   token metrics  \nsecond line</USER_REQUEST>',
      }),
      '{corrupt json line',
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-27T17:05:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 500,
        thinking: 'SECRET_THINKING_TEXT',
      }),
      JSON.stringify({
        step_index: 4,
        type: 'CHECKPOINT',
        created_at: '2026-12-27T17:10:00Z',
        input_tokens: 2000,
        cache_read_tokens: 0,
        output_tokens: 300,
      }),
    ]);

    writeTranscript(tmpDir, 'conv-beta-2222', [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-25T10:00:00Z',
        content: '<USER_REQUEST>Old task from 3 days ago</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T10:05:00Z',
        model: 'claude-opus-5-5-high',
        input_tokens: 160000,
        cache_read_tokens: 40000,
        output_tokens: 1000,
      }),
    ]);

    const nowMs = Date.parse('2026-12-28T05:00:00Z');
    const todayReport = getUsageReport({
      dataDir: tmpDir,
      pluginDataDir,
      range: 'today',
      timeZone: 'Asia/Shanghai',
      nowMs,
    });
    assert.equal(todayReport.summary.conversationCount, 1);
    assert.equal(todayReport.summary.totalTokens, 12800);
    assert.equal(todayReport.conversations[0].title, 'Analyze token metrics');
    assert.ok(todayReport.byModel.some((m) => m.model === 'checkpoint-summary'));

    const todayUtc = getUsageReport({
      dataDir: tmpDir,
      pluginDataDir,
      range: 'today',
      timeZone: 'UTC',
      nowMs,
    });
    assert.equal(todayUtc.summary.conversationCount, 0);

    const weekReport = getUsageReport({
      dataDir: tmpDir,
      pluginDataDir,
      range: '7d',
      timeZone: 'Asia/Shanghai',
      nowMs,
    });
    assert.equal(weekReport.daily.length, 7);
    assert.equal(weekReport.summary.conversationCount, 2);
    assert.equal(weekReport.summary.over150kConversations, 1);
    assert.equal(weekReport.summary.peakContextTokens, 200000);

    console.log('[test]   OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearCache();
  }
}

function runMultiDeviceSyncRoundTrip() {
  console.log('[test] 2/4 Multi-device sync folder round-trip (macOS + Windows + corrupt file)...');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-sync-'));
  const macData = path.join(tmpRoot, 'mac-data');
  const macPluginData = path.join(tmpRoot, 'mac-plugin-data');
  const syncDir = path.join(tmpRoot, 'cloud-sync');

  try {
    clearCache();
    fs.mkdirSync(macData, { recursive: true });
    fs.writeFileSync(path.join(macData, 'installation_id'), 'mac-dev-001\n', 'utf8');
    writeTranscript(macData, 'mac-conv-1', [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-28T01:00:00Z',
        content: '<USER_REQUEST>PRIVATE_PROMPT_SHOULD_NOT_LEAK</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T01:02:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 5000,
        cache_read_tokens: 15000,
        output_tokens: 1000,
        thinking: 'SECRET_THOUGHT_CHAIN',
      }),
    ]);

    // Configure Mac sync with redactTitles: true
    const saved = saveSyncConfig(macPluginData, macData, {
      syncDir,
      deviceName: 'MacBook Pro',
      redactTitles: true,
      autoSync: true,
    });
    assert.equal(saved.ok, true);

    // Trigger export
    const macOnly = getUsageReport({
      dataDir: macData,
      pluginDataDir: macPluginData,
      range: 'all',
      forceSync: true,
    });
    assert.equal(macOnly.syncStatus.enabled, true);

    const exportedPath = path.join(syncDir, 'device-mac-dev-001.json');
    assert.ok(fs.existsSync(exportedPath), 'Expected device-mac-dev-001.json to be written');
    const rawExport = fs.readFileSync(exportedPath, 'utf8');
    assert.ok(!rawExport.includes('PRIVATE_PROMPT_SHOULD_NOT_LEAK'), 'Prompt must never leak into snapshot');
    assert.ok(!rawExport.includes('SECRET_THOUGHT_CHAIN'), 'Thinking text must never leak into snapshot');
    const parsedExport = JSON.parse(rawExport);
    assert.equal(parsedExport.conversations[0].title, 'Session mac-conv', 'redactTitles must redact titles');

    // Add simulated Windows snapshot + a corrupt JSON file
    const winSnapshot = {
      schemaVersion: 1,
      deviceId: 'win-dev-002',
      deviceName: 'Windows PC',
      platform: 'win32',
      hostname: 'DESKTOP-WIN',
      exportedAt: '2026-12-28T04:00:00Z',
      timeZone: 'Asia/Shanghai',
      conversations: [
        {
          conversationId: 'win-conv-99',
          title: 'Windows SQL Debug',
          workspace: 'winproj',
          isSubagent: false,
          parentConversationId: null,
          mtimeMs: Date.parse('2026-12-28T03:55:00Z'),
          events: [
            { s: 2, t: 'PLANNER_RESPONSE', m: 'claude-opus-5-5-high', at: '2026-12-28T03:50:00Z', i: 10000, c: 30000, o: 2000 },
            { s: 4, t: 'PLANNER_RESPONSE', m: 'claude-opus-5-5-high', at: '2026-12-28T03:55:00Z', i: 2000, c: 40000, o: 800 },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(syncDir, 'device-win-dev-002.json'), JSON.stringify(winSnapshot), 'utf8');
    fs.writeFileSync(path.join(syncDir, 'device-corrupt.json'), '{not-valid-json', 'utf8');

    // Combined report on Mac
    const combined = getUsageReport({
      dataDir: macData,
      pluginDataDir: macPluginData,
      range: 'all',
    });
    assert.equal(combined.byDevice.length, 2, 'Expected 2 devices in byDevice');
    assert.equal(combined.summary.totalTokens, 21000 + 84800);
    assert.equal(combined.syncStatus.remoteDeviceCount, 1);
    assert.equal(combined.syncStatus.warningCount, 1, 'Expected corrupt file counted as warning');

    // Filter by Windows device only
    const winOnly = getUsageReport({
      dataDir: macData,
      pluginDataDir: macPluginData,
      range: 'all',
      device: 'win-dev-002',
    });
    assert.equal(winOnly.summary.totalTokens, 84800);
    assert.equal(winOnly.summary.conversationCount, 1);

    // Filter by Mac device only
    const macFiltered = getUsageReport({
      dataDir: macData,
      pluginDataDir: macPluginData,
      range: 'all',
      device: 'mac-dev-001',
    });
    assert.equal(macFiltered.summary.totalTokens, 21000);

    // Remote conversation drill-down
    const winDetail = getConversationDetail('win-conv-99', {
      dataDir: macData,
      pluginDataDir: macPluginData,
      deviceId: 'win-dev-002',
    });
    assert.equal(winDetail.found, true);
    assert.equal(winDetail.isLocal, false);
    assert.equal(winDetail.platform, 'win32');
    assert.equal(winDetail.turns.length, 2);

    console.log('[test]   OK');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    clearCache();
  }
}

function runRealDataSmokeTest() {
  console.log('[test] 3/4 Real ~/.gemini/antigravity smoke test...');
  const tmpPluginData = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-smoke-'));
  try {
    clearCache();
    const t0 = performance.now();
    const cold = getUsageReport({ range: 'all', pluginDataDir: tmpPluginData });
    const coldMs = performance.now() - t0;

    const t1 = performance.now();
    const warm = getUsageReport({ range: 'all', pluginDataDir: tmpPluginData });
    const warmMs = performance.now() - t1;

    assert.ok(cold.totalFilesScanned > 0);
    assert.ok(cold.summary.totalTokens > 0);
    assert.ok(cold.summary.cacheHitRate >= 0 && cold.summary.cacheHitRate <= 1);
    assert.equal(cold.summary.totalTokens, warm.summary.totalTokens);
    assert.ok(warmMs < 50, `Expected warm cache < 50ms, got ${warmMs.toFixed(1)}ms`);

    console.log(
      `[test]   OK (files=${cold.totalFilesScanned}, total=${cold.summary.totalTokens.toLocaleString('en-US')}, hitRate=${(cold.summary.cacheHitRate * 100).toFixed(1)}%, cold=${coldMs.toFixed(1)}ms, warm=${warmMs.toFixed(1)}ms)`
    );
  } finally {
    fs.rmSync(tmpPluginData, { recursive: true, force: true });
  }
}

async function runIsolatedStandaloneMcpE2ETest() {
  console.log('[test] 4/4 Isolated standalone MCP E2E test (no node_modules)...');
  assert.ok(fs.existsSync(portableDir), 'dist/token-usage-portable missing; run npm run pack first');

  const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-iso-'));
  const isoPlugin = path.join(isoRoot, 'plugin');
  const isoPluginData = path.join(isoRoot, 'plugin-data');
  const isoSyncDir = path.join(isoRoot, 'sync');

  fs.cpSync(portableDir, isoPlugin, { recursive: true });
  const isoServer = path.join(isoPlugin, 'dist', 'server.mjs');
  assert.ok(!fs.existsSync(path.join(isoPlugin, 'node_modules')), 'Portable bundle must not contain node_modules');

  const transport = new StdioClientTransport({
    command: 'node',
    args: [isoServer, `--data-dir=${isoPluginData}`],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'token-usage-iso-test', version: '1.1.0' }, {});

  try {
    await client.connect(transport);

    const toolsRes = await client.listTools();
    const names = toolsRes.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'configure_token_sync',
      'get_conversation_tokens',
      'get_token_usage',
      'open_token_dashboard',
    ]);

    const openTool = toolsRes.tools.find((t) => t.name === 'open_token_dashboard');
    assert.equal(openTool?._meta?.ui?.resourceUri, 'ui://token-usage/dashboard.html');
    const epTypes = (openTool?._meta?.['com.google.antigravity/ui']?.entrypoints || [])
      .map((e) => e.type)
      .sort();
    assert.deepEqual(epTypes, ['aux_pane', 'global']);

    const readRes = await client.readResource({ uri: 'ui://token-usage/dashboard.html' });
    const content = readRes.contents[0];
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    const html = content.text;
    const htmlBytes = Buffer.byteLength(html, 'utf8');
    assert.ok(htmlBytes > 10 * 1024 && htmlBytes < 10 * 1024 * 1024);
    assert.ok(!/<script[^>]+src=["']https?:\/\//i.test(html));
    assert.ok(!/<link[^>]+href=["']https?:\/\//i.test(html));

    const openRes = await client.callTool({ name: 'open_token_dashboard', arguments: {} });
    const scBytes = Buffer.byteLength(JSON.stringify(openRes.structuredContent), 'utf8');
    assert.ok(scBytes < 1024 * 1024);
    assert.ok(openRes.structuredContent.syncStatus !== undefined);

    const cfgRes = await client.callTool({
      name: 'configure_token_sync',
      arguments: {
        syncDir: isoSyncDir,
        deviceName: 'Iso Mac Test',
        redactTitles: true,
        autoSync: true,
        syncNow: true,
      },
    });
    assert.equal(cfgRes.structuredContent.ok, true);
    assert.equal(cfgRes.structuredContent.syncStatus.enabled, true);
    assert.equal(cfgRes.structuredContent.syncStatus.deviceName, 'Iso Mac Test');

    const latest = await client.callTool({
      name: 'get_conversation_tokens',
      arguments: { conversationId: 'latest' },
    });
    assert.equal(latest.structuredContent.found, true);

    // Test --export-only CLI mode on isolated standalone binary
    const cliOut = execFileSync(
      'node',
      [isoServer, '--export-only', `--data-dir=${isoPluginData}`, `--sync-dir=${isoSyncDir}`],
      { encoding: 'utf8' }
    ).trim();
    const cliJson = JSON.parse(cliOut);
    assert.equal(cliJson.ok, true, '--export-only should return ok: true');
    assert.ok(cliJson.fileName && fs.existsSync(path.join(isoSyncDir, cliJson.fileName)));

    console.log(
      `[test]   OK (html=${(htmlBytes / 1024).toFixed(1)} KB, openPayload=${(scBytes / 1024).toFixed(1)} KB, server=${(fs.statSync(isoServer).size / 1024).toFixed(1)} KB, exportOnly=${cliJson.fileName})`
    );
  } finally {
    await client.close();
    fs.rmSync(isoRoot, { recursive: true, force: true });
  }
}

async function main() {
  runWorkspaceAndSyntheticTests();
  runMultiDeviceSyncRoundTrip();
  runRealDataSmokeTest();
  await runIsolatedStandaloneMcpE2ETest();
  console.log('[test] ALL CHECKS PASSED');
}

main().catch((err) => {
  console.error('[test] FAILED:', err);
  process.exit(1);
});
