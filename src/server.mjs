import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  exportLocalSnapshotOnly,
  getConversationDetail,
  getDataDir,
  getUsageReport,
} from './analytics.mjs';
import {
  loadSyncConfig,
  saveSyncConfig,
  syncWithSshPeer,
  triggerSshSyncIfDue,
} from './sync.mjs';

const APP_URI = 'ui://token-usage/dashboard.html';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseCliArgs(argv) {
  let pluginDataDir;
  let syncDir;
  let exportOnly = false;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--export-only') {
      exportOnly = true;
    } else if (arg.startsWith('--data-dir=')) {
      pluginDataDir = arg.slice('--data-dir='.length).trim();
    } else if (arg === '--data-dir' && argv[i + 1]) {
      pluginDataDir = argv[++i].trim();
    } else if (arg.startsWith('--sync-dir=')) {
      syncDir = arg.slice('--sync-dir='.length).trim();
    } else if (arg === '--sync-dir' && argv[i + 1]) {
      syncDir = argv[++i].trim();
    }
  }
  return { pluginDataDir, syncDir, exportOnly };
}

const cliArgs = parseCliArgs(process.argv);
const pluginDataDir = cliArgs.pluginDataDir;

// Fast CLI-only export mode used by SSH peer sync (writes ONLY JSON to stdout, no MCP stdio loop)
if (cliArgs.exportOnly) {
  const result = exportLocalSnapshotOnly({
    pluginDataDir,
    syncDir: cliArgs.syncDir,
  });
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(result.ok ? 0 : 1);
}

function fmtCompact(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

function fmtPct(rate) {
  return `${((Number(rate) || 0) * 100).toFixed(1)}%`;
}

function rangeLabel(range) {
  switch (range) {
    case 'today':
      return '今天 (Today)';
    case '7d':
      return '近 7 天 (Last 7d)';
    case '30d':
      return '近 30 天 (Last 30d)';
    case 'all':
      return '全部 (All Time)';
    default:
      return range;
  }
}

function platformLabel(p) {
  if (p === 'darwin') return 'macOS';
  if (p === 'win32') return 'Windows';
  if (p === 'linux') return 'Linux';
  return p || 'Unknown';
}

function localSnapshotPathFor(cfg) {
  if (!cfg?.syncDir || !cfg?.deviceId) return null;
  return path.join(cfg.syncDir, `device-${cfg.deviceId}.json`);
}

function formatMarkdownSummary(report) {
  const s = report.summary;
  const syncNote = report.syncStatus?.enabled
    ? `已同步 ${1 + (report.syncStatus.remoteDeviceCount || 0)} 台设备`
    : '仅本机';
  const lines = [
    `## Antigravity Token Usage — ${rangeLabel(report.filters.range)}`,
    `- **时区**: ${report.timeZone} | **设备范围**: ${syncNote} | **本机日志**: ${report.totalFilesScanned} 个对话`,
    `- **总 Token**: **${fmtCompact(s.totalTokens)}** (${s.totalTokens.toLocaleString('en-US')})`,
    `- **净新增输入 (Uncached Input)**: ${fmtCompact(s.inputTokens)} (${s.inputTokens.toLocaleString('en-US')})`,
    `- **缓存读取 (Cache Read)**: ${fmtCompact(s.cacheReadTokens)} (${s.cacheReadTokens.toLocaleString('en-US')}) — 命中率 **${fmtPct(s.cacheHitRate)}**`,
    `- **输出 (Output incl. thinking/tools)**: ${fmtCompact(s.outputTokens)} (${s.outputTokens.toLocaleString('en-US')})`,
    `- **调用轮数 / 对话数 / 活跃天数**: ${s.turnCount.toLocaleString('en-US')} turns / ${s.conversationCount} conversations / ${s.activeDays} days`,
    `- **上下文峰值**: ${fmtCompact(s.peakContextTokens)} (超 150k: ${s.over150kConversations} 个, 超 300k: ${s.over300kConversations} 个)`,
  ];

  if (report.byDevice && report.byDevice.length > 1) {
    lines.push('', '### 按设备分布');
    lines.push('| 设备 | 系统 | 总 Token | 占比 | 新增输入 | 输出 | 缓存命中率 | 对话数 |');
    lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const d of report.byDevice) {
      const label = d.isLocal ? `${d.deviceName} (本机)` : d.deviceName;
      lines.push(
        `| ${label} | ${platformLabel(d.platform)} | ${fmtCompact(d.totalTokens)} | ${fmtPct(d.share)} | ${fmtCompact(d.inputTokens)} | ${fmtCompact(d.outputTokens)} | ${fmtPct(d.cacheHitRate)} | ${d.conversations} |`
      );
    }
  }

  if (report.byModel.length > 0) {
    lines.push('', '### 按模型分布 (Top Models)');
    lines.push('| 模型 | 总 Token | 占比 | 新增输入 | 缓存读取 | 输出 | 缓存命中率 | 轮数 |');
    lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const m of report.byModel.slice(0, 8)) {
      lines.push(
        `| ${m.displayName} | ${fmtCompact(m.totalTokens)} | ${fmtPct(m.share)} | ${fmtCompact(m.inputTokens)} | ${fmtCompact(m.cacheReadTokens)} | ${fmtCompact(m.outputTokens)} | ${fmtPct(m.cacheHitRate)} | ${m.turns} |`
      );
    }
  }

  if (report.conversations.length > 0) {
    lines.push('', '### 消耗 Top 5 对话');
    lines.push('| 对话 | 设备 | 工作区 | 总 Token | 上下文峰值 | 缓存命中率 | 轮数 |');
    lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: |');
    for (const c of report.conversations.slice(0, 5)) {
      const safeTitle = c.title.replace(/\|/g, '/');
      lines.push(
        `| ${safeTitle} | ${c.deviceName} | ${c.workspace} | ${fmtCompact(c.totalTokens)} | ${fmtCompact(c.peakContextTokens)} | ${fmtPct(c.cacheHitRate)} | ${c.turns} |`
      );
    }
  }

  return lines.join('\n');
}

function formatConversationSummary(detail) {
  if (!detail.found) {
    return `未找到对话: ${detail.error || detail.conversationId || 'unknown'}`;
  }
  const s = detail.summary;
  const lines = [
    `## 对话 Token 详情: ${detail.title}`,
    `- **ID**: \`${detail.conversationId}\` | **设备**: ${detail.deviceName} (${platformLabel(detail.platform)}${detail.isLocal ? ' / 本机' : ' / 远端'}) | **工作区**: ${detail.workspace}${detail.isSubagent ? ' | **子任务**' : ''}`,
    `- **总 Token**: **${fmtCompact(s.totalTokens)}** (${s.totalTokens.toLocaleString('en-US')})`,
    `- **新增输入**: ${fmtCompact(s.inputTokens)} | **缓存读取**: ${fmtCompact(s.cacheReadTokens)} (${fmtPct(s.cacheHitRate)}) | **输出**: ${fmtCompact(s.outputTokens)}`,
    `- **轮数**: ${detail.totalTurns}${detail.truncatedTurns ? ` (展示最近 ${detail.turns.length} 轮)` : ''} | **压缩次数**: ${detail.checkpointCount} | **峰值上下文**: ${fmtCompact(s.peakContextTokens)}`,
  ];

  if (detail.byModel.length > 0) {
    lines.push('', '### 模型使用');
    for (const m of detail.byModel) {
      lines.push(
        `- ${m.displayName}: ${fmtCompact(m.totalTokens)} (${fmtPct(m.share)}), 命中率 ${fmtPct(m.cacheHitRate)}, ${m.turns} 轮`
      );
    }
  }
  return lines.join('\n');
}

const UsageFilterSchema = {
  range: z
    .enum(['today', '7d', '30d', 'all'])
    .optional()
    .describe('Time range window bucketed in local timezone. Defaults to "30d".'),
  device: z.string().optional().describe('Device ID filter or "all". Defaults to "all".'),
  model: z.string().optional().describe('Model ID filter or "all". Defaults to "all".'),
  workspace: z.string().optional().describe('Workspace basename filter or "all". Defaults to "all".'),
  includeSubagents: z.boolean().optional().describe('Include subagent conversations. Defaults to true.'),
  includeCheckpoints: z.boolean().optional().describe('Include CHECKPOINT compaction events. Defaults to true.'),
  search: z.string().optional().describe('Case-insensitive substring search across title, ID, workspace, device, or model.'),
  sortBy: z
    .enum(['total', 'input', 'output', 'peakContext', 'lastActive'])
    .optional()
    .describe('Conversation sort column. Defaults to "total".'),
  limit: z.number().int().min(1).max(200).optional().describe('Max conversations returned (1-200). Defaults to 100.'),
  timeZone: z.string().optional().describe('IANA timezone string for local date bucketing.'),
};

function readDashboardHtml() {
  const htmlPath = process.env.TOKEN_USAGE_APP_HTML || path.join(__dirname, 'app.html');
  return fs.readFileSync(htmlPath, 'utf8');
}

const server = new McpServer({
  name: 'token-usage',
  version: '1.2.0',
});

server.registerResource(
  'Token Usage Dashboard',
  APP_URI,
  {
    title: 'Token Usage Dashboard',
    description: 'Interactive MCP App dashboard for local and multi-device Antigravity token usage.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const html = readDashboardHtml();
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: html,
        },
      ],
    };
  }
);

server.registerTool(
  'open_token_dashboard',
  {
    title: 'Token Usage',
    description:
      'Open the interactive Antigravity Token Usage dashboard (sidebar, side pane, or inline) with multi-device sync folder / SSH peer aggregation, daily trends, model distribution, cache hit rates, and conversation context peaks.',
    inputSchema: UsageFilterSchema,
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Token Usage' },
          { type: 'global', title: 'Token Usage' },
        ],
      },
    },
  },
  async (args = {}) => {
    const report = getUsageReport({ ...args, pluginDataDir });
    const cfg = loadSyncConfig(pluginDataDir, getDataDir());
    if (cfg.sshPeer?.enabled) {
      triggerSshSyncIfDue(cfg, localSnapshotPathFor(cfg));
    }
    return {
      content: [{ type: 'text', text: formatMarkdownSummary(report) }],
      structuredContent: report,
    };
  }
);

server.registerTool(
  'get_token_usage',
  {
    title: 'Get Token Usage',
    description:
      'Query aggregated local and synced remote Antigravity token usage across devices, conversations, models, workspaces, and days.',
    inputSchema: {
      ...UsageFilterSchema,
      forceSync: z.boolean().optional().describe('Force re-exporting local snapshot and running SSH peer sync immediately.'),
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  async (args = {}) => {
    const cfg = loadSyncConfig(pluginDataDir, getDataDir());
    if (args.forceSync && cfg.sshPeer?.enabled && cfg.syncDir) {
      const exp = exportLocalSnapshotOnly({ pluginDataDir, timeZone: args.timeZone });
      await syncWithSshPeer(cfg, exp.filePath || localSnapshotPathFor(cfg), { force: true });
    }
    const report = getUsageReport({ ...args, pluginDataDir });
    if (!args.forceSync && cfg.sshPeer?.enabled) {
      triggerSshSyncIfDue(cfg, localSnapshotPathFor(cfg));
    }
    return {
      content: [{ type: 'text', text: formatMarkdownSummary(report) }],
      structuredContent: report,
    };
  }
);

server.registerTool(
  'get_conversation_tokens',
  {
    title: 'Get Conversation Tokens',
    description:
      'Get turn-by-turn token usage and context window growth for a single local or synced remote Antigravity conversation.',
    inputSchema: {
      conversationId: z
        .string()
        .optional()
        .describe('Conversation ID (exact or prefix) or "latest". Defaults to "latest".'),
      deviceId: z
        .string()
        .optional()
        .describe('Optional device ID to disambiguate remote vs local conversations.'),
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  async (args = {}) => {
    const detail = getConversationDetail(args.conversationId || 'latest', {
      deviceId: args.deviceId,
      pluginDataDir,
    });
    return {
      content: [{ type: 'text', text: formatConversationSummary(detail) }],
      structuredContent: detail,
    };
  }
);

server.registerTool(
  'configure_token_sync',
  {
    title: 'Configure Token Sync',
    description:
      'Configure the shared sync folder (OneDrive, iCloud, Syncthing, Dropbox, Google Drive), optional SSH peer host, device display name, title redaction, and auto-sync settings.',
    inputSchema: {
      syncDir: z.string().optional().describe('Path to the shared sync folder (empty string disables sync).'),
      deviceName: z.string().optional().describe('Friendly display name for this device.'),
      redactTitles: z.boolean().optional().describe('Replace conversation titles with "Session <id>" in exported snapshots.'),
      autoSync: z.boolean().optional().describe('Automatically export/import snapshots when querying usage.'),
      sshHost: z.string().optional().describe('Optional SSH host alias for automatic peer sync (empty disables).'),
      syncNow: z.boolean().optional().describe('Force exporting and syncing immediately after saving.'),
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  async (args = {}) => {
    const dataDir = getDataDir();
    const patch = {
      syncDir: args.syncDir,
      deviceName: args.deviceName,
      redactTitles: args.redactTitles,
      autoSync: args.autoSync,
    };
    if (args.sshHost !== undefined) {
      const trimmedHost = args.sshHost.trim();
      patch.sshPeer = trimmedHost ? { host: trimmedHost, enabled: true } : null;
    }

    const saveResult = saveSyncConfig(pluginDataDir, dataDir, patch);
    if (!saveResult.ok) {
      const fallbackReport = getUsageReport({ pluginDataDir });
      return {
        content: [{ type: 'text', text: `同步配置保存失败: ${saveResult.error}` }],
        structuredContent: {
          ok: false,
          error: saveResult.error,
          syncStatus: fallbackReport.syncStatus,
          availableDevices: fallbackReport.availableDevices,
        },
      };
    }

    if (args.syncNow && saveResult.config.syncDir && saveResult.config.sshPeer?.enabled) {
      const exp = exportLocalSnapshotOnly({ pluginDataDir });
      await syncWithSshPeer(saveResult.config, exp.filePath || localSnapshotPathFor(saveResult.config), {
        force: true,
      });
    }

    const report = getUsageReport({
      pluginDataDir,
      forceSync: Boolean(args.syncNow && saveResult.config.syncDir),
    });
    const statusText = report.syncStatus.enabled
      ? `已启用多设备同步\n- **本机名称**: ${report.syncStatus.deviceName}\n- **同步目录**: \`${report.syncStatus.syncDir}\`\n- **标题脱敏**: ${report.syncStatus.redactTitles ? '是' : '否'}\n- **SSH 自动同步**: ${report.syncStatus.sshPeer?.enabled ? report.syncStatus.sshPeer.host : '未启用'}\n- **已发现远端设备**: ${report.syncStatus.remoteDeviceCount} 台`
      : `已关闭多设备同步（当前仅统计本机 **${report.syncStatus.deviceName}**）`;

    return {
      content: [{ type: 'text', text: statusText }],
      structuredContent: {
        ok: true,
        syncStatus: report.syncStatus,
        availableDevices: report.availableDevices,
        report,
      },
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[token-usage] Fatal server error:', err);
  process.exit(1);
});
