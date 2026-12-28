import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: string;
  isLocal: boolean;
  lastSyncedAt: string | null;
}

interface SshPeerStatus {
  enabled: boolean;
  host: string;
  platform: string;
  minIntervalSec: number;
  lastSuccessAt: string | null;
  lastError: string | null;
  inProgress: boolean;
}

interface SyncStatus {
  enabled: boolean;
  syncDir: string;
  syncDirFromEnv: boolean;
  deviceId: string;
  deviceName: string;
  platform: string;
  redactTitles: boolean;
  autoSync: boolean;
  lastExportedAt: string | null;
  remoteDeviceCount: number;
  warningCount?: number;
  error: string | null;
  suggestedDirs: string[];
  sshPeer?: SshPeerStatus | null;
}

interface SummaryStats {
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  promptTokens: number;
  cacheHitRate: number;
  turnCount: number;
  conversationCount: number;
  activeDays: number;
  peakContextTokens: number;
  over150kConversations: number;
  over300kConversations: number;
}

interface DailyPoint {
  date: string;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  turns: number;
  conversations: number;
}

interface ModelRow {
  model: string;
  displayName: string;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  turns: number;
  conversations: number;
  share: number;
}

interface DeviceRow {
  deviceId: string;
  deviceName: string;
  platform: string;
  isLocal: boolean;
  lastSyncedAt: string | null;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  turns: number;
  conversations: number;
  share: number;
}

interface ConversationRow {
  conversationId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  isLocal: boolean;
  title: string;
  workspace: string;
  isSubagent: boolean;
  parentConversationId: string | null;
  primaryModel: string;
  primaryModelName: string;
  models: string[];
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  turns: number;
  peakContextTokens: number;
  firstActiveAt: string | null;
  lastActiveAt: string;
}

interface UsageReport {
  filters: {
    range: 'today' | '7d' | '30d' | 'all';
    device: string;
    model: string;
    workspace: string;
    includeSubagents: boolean;
    includeCheckpoints: boolean;
    search: string;
    sortBy: 'total' | 'input' | 'output' | 'peakContext' | 'lastActive';
    limit: number;
  };
  timeZone: string;
  generatedAt: string;
  totalFilesScanned: number;
  totalConversationsScanned?: number;
  syncStatus: SyncStatus;
  summary: SummaryStats;
  daily: DailyPoint[];
  byModel: ModelRow[];
  byDevice: DeviceRow[];
  conversations: ConversationRow[];
  availableModels: Array<{ model: string; displayName: string }>;
  availableWorkspaces: string[];
  availableDevices: DeviceInfo[];
}

interface TurnEntry {
  stepIndex: number;
  createdAt: string | null;
  type: string;
  model: string;
  displayName: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  promptTokens: number;
  totalTokens: number;
  cacheHitRate: number;
}

interface ConversationDetail {
  found: boolean;
  error?: string;
  conversationId?: string;
  deviceId?: string;
  deviceName?: string;
  platform?: string;
  isLocal?: boolean;
  title?: string;
  workspace?: string;
  isSubagent?: boolean;
  parentConversationId?: string | null;
  totalTurns?: number;
  truncatedTurns?: boolean;
  checkpointCount?: number;
  summary?: {
    totalTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    promptTokens: number;
    cacheHitRate: number;
    peakContextTokens: number;
    firstActiveAt: string | null;
    lastActiveAt: string;
  };
  byModel?: Array<{
    model: string;
    displayName: string;
    totalTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    turns: number;
    share: number;
  }>;
  turns?: TurnEntry[];
}

type RangeKey = 'today' | '7d' | '30d' | 'all';
type SortKey = 'total' | 'input' | 'output' | 'peakContext' | 'lastActive';
type ChartMode = 'all' | 'active';

interface FilterState {
  range: RangeKey;
  device: string;
  model: string;
  workspace: string;
  includeSubagents: boolean;
  includeCheckpoints: boolean;
  search: string;
  sortBy: SortKey;
  timeZone?: string;
}

const state: {
  filters: FilterState;
  chartMode: ChartMode;
  report: UsageReport | null;
  hasReceivedInitialResult: boolean;
  requestSeq: number;
  searchTimer: number | null;
} = {
  filters: {
    range: '30d',
    device: 'all',
    model: 'all',
    workspace: 'all',
    includeSubagents: true,
    includeCheckpoints: true,
    search: '',
    sortBy: 'total',
  },
  chartMode: 'all',
  report: null,
  hasReceivedInitialResult: false,
  requestSeq: 0,
  searchTimer: null,
};

const app = new App({ name: 'Token Usage', version: '1.1.0' }, {});

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtCompact(n: number | undefined): string {
  const num = Number(n) || 0;
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

function fmtInt(n: number | undefined): string {
  return (Number(n) || 0).toLocaleString('en-US');
}

function fmtPct(rate: number | undefined): string {
  return `${((Number(rate) || 0) * 100).toFixed(1)}%`;
}

function platformLabel(p: string | undefined): string {
  if (p === 'darwin') return 'macOS';
  if (p === 'win32') return 'Windows';
  if (p === 'linux') return 'Linux';
  return p || 'Unknown';
}

function fmtTimeShort(iso: string | null | undefined, tz?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz || state.filters.timeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString().slice(5, 16).replace('T', ' ');
  }
}

function fmtAxisDate(ymd: string): string {
  return ymd.length >= 10 ? ymd.slice(5) : ymd;
}

function rangeDisplayName(range: RangeKey): string {
  switch (range) {
    case 'today':
      return '今天';
    case '7d':
      return '近 7 天';
    case '30d':
      return '近 30 天';
    case 'all':
      return '全部';
  }
}

function setLoading(loading: boolean): void {
  const root = $('app');
  const pill = $('status-pill');
  const btn = $('refresh-btn');
  if (loading) {
    root.classList.add('loading');
    pill.classList.remove('hidden');
    btn.classList.add('spinning');
  } else {
    root.classList.remove('loading');
    pill.classList.add('hidden');
    btn.classList.remove('spinning');
  }
}

function showError(msg: string | null): void {
  const banner = $('error-banner');
  if (!msg) {
    banner.classList.add('hidden');
    banner.textContent = '';
  } else {
    banner.classList.remove('hidden');
    banner.textContent = msg;
  }
}

function syncControlsFromFilters(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-range]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.range === state.filters.range);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-chart-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.chartMode === state.chartMode);
  });
  const cacheLegend = document.querySelector<HTMLElement>('[data-legend="cache"]');
  if (cacheLegend) {
    cacheLegend.classList.toggle('dimmed', state.chartMode === 'active');
  }
  ($('toggle-subagents') as HTMLInputElement).checked = state.filters.includeSubagents;
  ($('toggle-checkpoints') as HTMLInputElement).checked = state.filters.includeCheckpoints;
  ($('sort-select') as HTMLSelectElement).value = state.filters.sortBy;
  const searchEl = $('search-input') as HTMLInputElement;
  if (document.activeElement !== searchEl && searchEl.value !== state.filters.search) {
    searchEl.value = state.filters.search;
  }
  $('clear-model-btn').classList.toggle('hidden', state.filters.model === 'all');
}

function updateSyncButton(sync: SyncStatus | undefined): void {
  const dot = $('sync-status-dot');
  const label = $('sync-btn-label');
  dot.classList.remove('ok', 'warn');
  if (!sync || !sync.enabled) {
    label.textContent = '多设备同步';
    return;
  }
  if (sync.error || sync.sshPeer?.lastError) {
    dot.classList.add('warn');
    label.textContent = sync.remoteDeviceCount > 0 ? `已同步 ${1 + sync.remoteDeviceCount} 台` : '同步异常';
    return;
  }
  dot.classList.add('ok');
  const totalDevices = 1 + (sync.remoteDeviceCount || 0);
  label.textContent = totalDevices > 1 ? `已同步 ${totalDevices} 台` : '同步已开启';
}

function populateSelectOptions(report: UsageReport): void {
  const deviceSel = $('device-select') as HTMLSelectElement;
  const devices = report.availableDevices || [];
  const currentDevice = state.filters.device;
  deviceSel.innerHTML =
    '<option value="all">全部设备</option>' +
    devices
      .map((d) => {
        const suffix = d.isLocal ? '本机' : platformLabel(d.platform);
        return `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.deviceName)} (${escapeHtml(suffix)})</option>`;
      })
      .join('');
  deviceSel.value = devices.some((d) => d.deviceId === currentDevice) ? currentDevice : 'all';

  const modelSel = $('model-select') as HTMLSelectElement;
  const currentModel = state.filters.model;
  modelSel.innerHTML =
    '<option value="all">全部模型</option>' +
    report.availableModels
      .map((m) => `<option value="${escapeHtml(m.model)}">${escapeHtml(m.displayName)}</option>`)
      .join('');
  modelSel.value = report.availableModels.some((m) => m.model === currentModel) ? currentModel : 'all';

  const wsSel = $('workspace-select') as HTMLSelectElement;
  const currentWs = state.filters.workspace;
  wsSel.innerHTML =
    '<option value="all">全部工作区</option>' +
    report.availableWorkspaces
      .map((w) => `<option value="${escapeHtml(w)}">${escapeHtml(w)}</option>`)
      .join('');
  wsSel.value = report.availableWorkspaces.includes(currentWs) ? currentWs : 'all';
}

function renderDeviceStrip(byDevice: DeviceRow[]): void {
  const strip = $('device-strip');
  if (!byDevice || byDevice.length <= 1) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = byDevice
    .map((d) => {
      const selected = state.filters.device === d.deviceId;
      const badge = d.isLocal ? '本机' : platformLabel(d.platform);
      return `<button type="button" class="device-card${selected ? ' selected' : ''}" data-device-id="${escapeHtml(d.deviceId)}" title="点击按此设备筛选">
        <div class="device-card-top">
          <span class="device-card-name">${escapeHtml(d.deviceName)}</span>
          <span class="pill ${d.isLocal ? 'pill-ok' : 'pill-device'}">${escapeHtml(badge)}</span>
        </div>
        <div class="device-card-val">${escapeHtml(fmtCompact(d.totalTokens))} <span style="font-size:12px;font-weight:500;color:var(--text-tertiary);">(${escapeHtml(fmtPct(d.share))})</span></div>
        <div class="device-card-meta">
          <span>输入 ${escapeHtml(fmtCompact(d.inputTokens))}</span>
          <span>输出 ${escapeHtml(fmtCompact(d.outputTokens))}</span>
          <span>命中 ${escapeHtml(fmtPct(d.cacheHitRate))}</span>
          <span>${d.conversations} 对话</span>
        </div>
      </button>`;
    })
    .join('');

  strip.querySelectorAll<HTMLButtonElement>('.device-card').forEach((card) => {
    card.addEventListener('click', () => {
      const id = card.dataset.deviceId || 'all';
      state.filters.device = state.filters.device === id ? 'all' : id;
      ($('device-select') as HTMLSelectElement).value = state.filters.device;
      void fetchReport();
    });
  });
}

function hideTooltip(): void {
  $('chart-tooltip').classList.add('hidden');
}

function positionTooltip(clientX: number, clientY: number, html: string): void {
  const tt = $('chart-tooltip');
  tt.innerHTML = html;
  tt.classList.remove('hidden');
  const pad = 12;
  const rect = tt.getBoundingClientRect();
  let left = clientX + pad;
  let top = clientY + pad;
  if (left + rect.width > window.innerWidth - 8) {
    left = Math.max(8, clientX - rect.width - pad);
  }
  if (top + rect.height > window.innerHeight - 8) {
    top = Math.max(8, clientY - rect.height - pad);
  }
  tt.style.left = `${left}px`;
  tt.style.top = `${top}px`;
}

function renderDailyChart(daily: DailyPoint[]): void {
  const wrap = $('daily-chart-wrap');
  if (!daily || daily.length === 0) {
    wrap.innerHTML = '<div class="empty-state">当前筛选条件下暂无每日数据</div>';
    return;
  }

  const mode = state.chartMode;
  const getBarValue = (d: DailyPoint) =>
    mode === 'all' ? d.totalTokens : d.inputTokens + d.outputTokens;
  const maxVal = Math.max(1, ...daily.map(getBarValue));

  const W = 680;
  const H = 215;
  const ml = 48;
  const mr = 10;
  const mt = 14;
  const mb = 28;
  const cw = W - ml - mr;
  const ch = H - mt - mb;

  const ticks = 4;
  const gridLines: string[] = [];
  for (let i = 0; i <= ticks; i++) {
    const ratio = i / ticks;
    const y = mt + ch - ratio * ch;
    const val = maxVal * ratio;
    gridLines.push(
      `<line class="grid-line" x1="${ml}" y1="${y.toFixed(1)}" x2="${W - mr}" y2="${y.toFixed(1)}" />`,
      `<text class="axis-label" x="${ml - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${escapeHtml(fmtCompact(val))}</text>`
    );
  }

  const n = daily.length;
  const slotW = cw / n;
  const barW = Math.max(3, Math.min(34, slotW * 0.66));
  const labelEvery = n <= 8 ? 1 : n <= 16 ? 2 : Math.ceil(n / 7);

  const bars: string[] = [];
  daily.forEach((d, i) => {
    const xCenter = ml + slotW * i + slotW / 2;
    const x = xCenter - barW / 2;
    let yCursor = mt + ch;

    const segs: Array<{ val: number; color: string }> =
      mode === 'all'
        ? [
            { val: d.cacheReadTokens, color: 'var(--tok-cache)' },
            { val: d.inputTokens, color: 'var(--tok-input)' },
            { val: d.outputTokens, color: 'var(--tok-output)' },
          ]
        : [
            { val: d.inputTokens, color: 'var(--tok-input)' },
            { val: d.outputTokens, color: 'var(--tok-output)' },
          ];

    const segRects: string[] = [];
    for (const seg of segs) {
      if (seg.val <= 0) continue;
      const h = Math.max(1.2, (seg.val / maxVal) * ch);
      const y = yCursor - h;
      segRects.push(
        `<rect x="${x.toFixed(1)}" y="${Math.max(mt, y).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.min(h, yCursor - mt).toFixed(1)}" rx="1.5" fill="${seg.color}" />`
      );
      yCursor = y;
    }

    const showLabel = i % labelEvery === 0 || i === n - 1;
    const xLabel = showLabel
      ? `<text class="axis-label" x="${xCenter.toFixed(1)}" y="${H - 8}" text-anchor="middle">${escapeHtml(fmtAxisDate(d.date))}</text>`
      : '';

    bars.push(
      ...segRects,
      `<rect class="bar-hit" data-day-idx="${i}" x="${(ml + slotW * i).toFixed(1)}" y="${mt}" width="${slotW.toFixed(1)}" height="${ch}" />`,
      xLabel
    );
  });

  wrap.innerHTML = `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${gridLines.join('')}${bars.join('')}</svg>`;

  wrap.querySelectorAll<SVGRectElement>('.bar-hit').forEach((hit) => {
    const idx = Number(hit.dataset.dayIdx);
    const d = daily[idx];
    if (!d) return;
    const onMove = (ev: MouseEvent) => {
      const denom = d.inputTokens + d.cacheReadTokens;
      const hitRate = denom > 0 ? d.cacheReadTokens / denom : 0;
      positionTooltip(
        ev.clientX,
        ev.clientY,
        `<div class="tt-title">${escapeHtml(d.date)}</div>
         <div class="tt-row"><span>总 Token</span><strong>${escapeHtml(fmtCompact(d.totalTokens))}</strong></div>
         <div class="tt-row"><span><i class="dot dot-cache"></i>缓存读取</span><span>${escapeHtml(fmtCompact(d.cacheReadTokens))}</span></div>
         <div class="tt-row"><span><i class="dot dot-input"></i>新增输入</span><span>${escapeHtml(fmtCompact(d.inputTokens))}</span></div>
         <div class="tt-row"><span><i class="dot dot-output"></i>输出</span><span>${escapeHtml(fmtCompact(d.outputTokens))}</span></div>
         <div class="tt-row"><span>命中率</span><span>${escapeHtml(fmtPct(hitRate))}</span></div>
         <div class="tt-row"><span>轮数 / 对话</span><span>${d.turns} / ${d.conversations}</span></div>`
      );
    };
    hit.addEventListener('mouseenter', onMove);
    hit.addEventListener('mousemove', onMove);
    hit.addEventListener('mouseleave', hideTooltip);
  });
}

function renderModels(byModel: ModelRow[]): void {
  const list = $('model-list');
  if (!byModel || byModel.length === 0) {
    list.innerHTML = '<div class="empty-state">暂无模型消耗记录</div>';
    return;
  }

  const maxTotal = Math.max(1, byModel[0].totalTokens);
  list.innerHTML = byModel
    .map((m) => {
      const selected = state.filters.model === m.model;
      const wScale = (m.totalTokens / maxTotal) * 100;
      const pCache = m.totalTokens > 0 ? (m.cacheReadTokens / m.totalTokens) * wScale : 0;
      const pInput = m.totalTokens > 0 ? (m.inputTokens / m.totalTokens) * wScale : 0;
      const pOutput = m.totalTokens > 0 ? (m.outputTokens / m.totalTokens) * wScale : 0;
      return `<button type="button" class="model-row${selected ? ' selected' : ''}" data-model-id="${escapeHtml(m.model)}" title="点击按此模型筛选">
        <div class="model-row-top">
          <span class="model-name">${escapeHtml(m.displayName)}</span>
          <span class="model-total">${escapeHtml(fmtCompact(m.totalTokens))} · ${escapeHtml(fmtPct(m.share))}</span>
        </div>
        <div class="model-bar-track">
          <div class="seg-cache" style="width:${pCache.toFixed(2)}%"></div>
          <div class="seg-input" style="width:${pInput.toFixed(2)}%"></div>
          <div class="seg-output" style="width:${pOutput.toFixed(2)}%"></div>
        </div>
        <div class="model-row-meta">
          <span>输入 ${escapeHtml(fmtCompact(m.inputTokens))}</span>
          <span>输出 ${escapeHtml(fmtCompact(m.outputTokens))}</span>
          <span>命中 ${escapeHtml(fmtPct(m.cacheHitRate))}</span>
          <span>${m.turns} 轮 / ${m.conversations} 对话</span>
        </div>
      </button>`;
    })
    .join('');

  list.querySelectorAll<HTMLButtonElement>('.model-row').forEach((row) => {
    row.addEventListener('click', () => {
      const id = row.dataset.modelId || 'all';
      state.filters.model = state.filters.model === id ? 'all' : id;
      ($('model-select') as HTMLSelectElement).value = state.filters.model;
      void fetchReport();
    });
  });
}

function renderPeakBadge(peak: number): string {
  const txt = fmtCompact(peak);
  if (peak >= 300_000) {
    return `<span class="pill pill-danger">${escapeHtml(txt)}</span>`;
  }
  if (peak >= 150_000) {
    return `<span class="pill pill-warn">${escapeHtml(txt)}</span>`;
  }
  return `<span>${escapeHtml(txt)}</span>`;
}

function renderConversations(rows: ConversationRow[], totalCount: number, showDevicePill: boolean): void {
  const badge = $('conv-count-badge');
  badge.textContent =
    rows.length < totalCount ? `${rows.length}/${totalCount}` : String(rows.length);

  const tbody = $('conv-tbody');
  if (!rows || rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">没有匹配的对话记录</td></tr>';
    return;
  }

  tbody.innerHTML = rows
    .map((c) => {
      const devTag = showDevicePill
        ? `<span class="pill ${c.isLocal ? 'pill-ok' : 'pill-device'}">${escapeHtml(c.deviceName)}</span>`
        : '';
      const subTag = c.isSubagent ? '<span class="pill pill-neutral">子任务</span>' : '';
      const wsTag = `<span class="pill pill-neutral">${escapeHtml(c.workspace)}</span>`;
      return `<tr class="conv-row" data-conv-id="${escapeHtml(c.conversationId)}" data-device-id="${escapeHtml(c.deviceId)}">
        <td>
          <div class="conv-title-main" title="${escapeHtml(c.title)} (${escapeHtml(c.conversationId)})">${escapeHtml(c.title)}</div>
          <div class="conv-tags">${devTag}${wsTag}${subTag}</div>
        </td>
        <td class="model-cell col-model" title="${escapeHtml(c.primaryModelName)}">${escapeHtml(c.primaryModelName)}</td>
        <td class="num">${c.turns}</td>
        <td class="num">${escapeHtml(fmtCompact(c.inputTokens))}</td>
        <td class="num">${escapeHtml(fmtCompact(c.cacheReadTokens))}</td>
        <td class="num">${escapeHtml(fmtCompact(c.outputTokens))}</td>
        <td class="num">${escapeHtml(fmtPct(c.cacheHitRate))}</td>
        <td class="num">${renderPeakBadge(c.peakContextTokens)}</td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll<HTMLTableRowElement>('.conv-row').forEach((tr) => {
    tr.addEventListener('click', () => {
      const cid = tr.dataset.convId;
      const did = tr.dataset.deviceId;
      if (cid) void openConversationDrawer(cid, did);
    });
  });
}

function renderReport(report: UsageReport): void {
  state.report = report;
  if (report.timeZone) {
    state.filters.timeZone = report.timeZone;
  }

  updateSyncButton(report.syncStatus);

  const updated = fmtTimeShort(report.generatedAt, report.timeZone);
  const devCount = (report.availableDevices || []).length;
  const devNote = devCount > 1 ? ` · ${devCount} 台设备` : '';
  $('subtitle').textContent = `${rangeDisplayName(report.filters.range)}${devNote} · 时区 ${report.timeZone} · 更新于 ${updated}`;
  $('daily-meta').textContent = `${report.daily.length} 天窗口 · ${report.summary.activeDays} 个活跃日`;

  const s = report.summary;
  $('kpi-total').textContent = fmtCompact(s.totalTokens);
  $('kpi-total-sub').textContent = `${fmtInt(s.totalTokens)} · ${fmtInt(s.turnCount)} 轮 / ${s.conversationCount} 对话`;

  const activeTokens = s.inputTokens + s.outputTokens;
  $('kpi-active').textContent = fmtCompact(activeTokens);
  $('kpi-input-inline').textContent = `输入 ${fmtCompact(s.inputTokens)}`;
  $('kpi-output-inline').textContent = `输出 ${fmtCompact(s.outputTokens)}`;

  $('kpi-cache-rate').textContent = fmtPct(s.cacheHitRate);
  $('kpi-cache-bar').style.width = `${Math.min(100, Math.max(0, s.cacheHitRate * 100)).toFixed(1)}%`;
  $('kpi-cache-sub').textContent = `缓存读取 ${fmtCompact(s.cacheReadTokens)} (${fmtInt(s.cacheReadTokens)})`;

  $('kpi-peak').textContent = fmtCompact(s.peakContextTokens);
  const badgeParts: string[] = [];
  if (s.over300kConversations > 0) {
    badgeParts.push(`<span class="pill pill-danger">>300k: ${s.over300kConversations}</span>`);
  }
  if (s.over150kConversations > 0) {
    badgeParts.push(`<span class="pill pill-warn">>150k: ${s.over150kConversations}</span>`);
  } else {
    badgeParts.push('<span class="pill pill-ok">全部 <150k</span>');
  }
  $('kpi-peak-badges').innerHTML = badgeParts.join('');

  if (report.syncStatus?.error) {
    showError(`同步提示: ${report.syncStatus.error}`);
  } else {
    showError(null);
  }

  populateSelectOptions(report);
  syncControlsFromFilters();
  renderDeviceStrip(report.byDevice || []);
  renderDailyChart(report.daily);
  renderModels(report.byModel);
  renderConversations(report.conversations, s.conversationCount, devCount > 1);
}

function renderContextChart(turns: TurnEntry[]): string {
  if (!turns || turns.length === 0) {
    return '<div class="empty-state">无轮次记录</div>';
  }
  const W = 620;
  const H = 170;
  const ml = 46;
  const mr = 10;
  const mt = 14;
  const mb = 22;
  const cw = W - ml - mr;
  const ch = H - mt - mb;

  const peak = Math.max(...turns.map((t) => t.promptTokens), 1);
  const maxY = Math.max(peak * 1.08, peak >= 100_000 ? 165_000 : peak * 1.15);

  const lines: string[] = [];
  for (let i = 0; i <= 3; i++) {
    const r = i / 3;
    const y = mt + ch - r * ch;
    lines.push(
      `<line class="grid-line" x1="${ml}" y1="${y.toFixed(1)}" x2="${W - mr}" y2="${y.toFixed(1)}" />`,
      `<text class="axis-label" x="${ml - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${escapeHtml(fmtCompact(maxY * r))}</text>`
    );
  }

  if (maxY >= 150_000) {
    const y150 = mt + ch - (150_000 / maxY) * ch;
    lines.push(
      `<line class="threshold-line" x1="${ml}" y1="${y150.toFixed(1)}" x2="${W - mr}" y2="${y150.toFixed(1)}" />`,
      `<text x="${W - mr - 2}" y="${(y150 - 4).toFixed(1)}" text-anchor="end" font-size="9.5" fill="var(--warn-fg)">150k 阈值</text>`
    );
  }

  const n = turns.length;
  const stepX = n > 1 ? cw / (n - 1) : cw / 2;
  const barW = Math.max(2, Math.min(12, (cw / Math.max(n, 1)) * 0.72));

  const rects = turns.map((t, i) => {
    const cx = n > 1 ? ml + stepX * i : ml + cw / 2;
    const x = cx - barW / 2;
    const hTotal = (t.promptTokens / maxY) * ch;
    const hCache = (t.cacheReadTokens / maxY) * ch;
    const hInput = Math.max(0, hTotal - hCache);
    const yCache = mt + ch - hCache;
    const yInput = yCache - hInput;
    const isCp = t.type === 'CHECKPOINT';
    return `<g>
      <rect x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, hCache).toFixed(1)}" fill="var(--tok-cache)" opacity="${isCp ? '0.45' : '0.9'}" />
      <rect x="${x.toFixed(1)}" y="${yInput.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, hInput).toFixed(1)}" fill="${isCp ? 'var(--tok-output)' : 'var(--tok-input)'}" />
    </g>`;
  });

  const firstStep = turns[0].stepIndex;
  const lastStep = turns[turns.length - 1].stepIndex;
  lines.push(
    `<text class="axis-label" x="${ml}" y="${H - 6}" text-anchor="start">#${firstStep}</text>`,
    `<text class="axis-label" x="${W - mr}" y="${H - 6}" text-anchor="end">#${lastStep}</text>`
  );

  return `<svg class="context-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${lines.join('')}${rects.join('')}</svg>`;
}

function closeDrawer(): void {
  $('drawer-backdrop').classList.add('hidden');
  $('detail-drawer').classList.add('hidden');
  hideTooltip();
}

async function openConversationDrawer(conversationId: string, deviceId?: string): Promise<void> {
  $('drawer-backdrop').classList.remove('hidden');
  $('detail-drawer').classList.remove('hidden');
  $('drawer-title').textContent = '正在加载对话明细…';
  $('drawer-meta').textContent = conversationId;
  $('drawer-body').innerHTML = '<div class="empty-state">正在读取轮次数据…</div>';

  try {
    const args: Record<string, unknown> = { conversationId };
    if (deviceId) args.deviceId = deviceId;
    const res = await app.callServerTool({
      name: 'get_conversation_tokens',
      arguments: args,
    });
    const detail = res.structuredContent as unknown as ConversationDetail | undefined;
    if (!detail || !detail.found || !detail.summary) {
      $('drawer-title').textContent = '无法加载对话';
      $('drawer-body').innerHTML = `<div class="empty-state">${escapeHtml(detail?.error || '未找到记录')}</div>`;
      return;
    }

    $('drawer-title').textContent = detail.title || conversationId;
    $('drawer-meta').innerHTML = [
      `<span class="mono">${escapeHtml(detail.conversationId)}</span>`,
      detail.deviceName
        ? `<span class="pill ${detail.isLocal ? 'pill-ok' : 'pill-device'}">${escapeHtml(detail.deviceName)} · ${escapeHtml(platformLabel(detail.platform))}</span>`
        : '',
      `<span class="pill pill-neutral">${escapeHtml(detail.workspace)}</span>`,
      detail.isSubagent ? '<span class="pill pill-neutral">子任务</span>' : '',
      detail.checkpointCount ? `<span class="pill pill-warn">压缩 ${detail.checkpointCount} 次</span>` : '',
    ].join('');

    const s = detail.summary;
    const modelChips = (detail.byModel || [])
      .map(
        (m) =>
          `<span class="pill pill-neutral">${escapeHtml(m.displayName)}: ${escapeHtml(fmtCompact(m.totalTokens))} (${escapeHtml(fmtPct(m.cacheHitRate))} 命中)</span>`
      )
      .join(' ');

    const turns = detail.turns || [];
    const turnRows = [...turns]
      .reverse()
      .map(
        (t) => `<tr>
          <td class="mono">#${t.stepIndex}</td>
          <td class="mono">${escapeHtml(fmtTimeShort(t.createdAt, state.filters.timeZone))}</td>
          <td>${t.type === 'CHECKPOINT' ? '<span class="pill pill-warn">压缩</span>' : '响应'}</td>
          <td class="model-cell" title="${escapeHtml(t.displayName)}">${escapeHtml(t.displayName)}</td>
          <td class="num">${escapeHtml(fmtCompact(t.inputTokens))}</td>
          <td class="num">${escapeHtml(fmtCompact(t.cacheReadTokens))}</td>
          <td class="num">${escapeHtml(fmtCompact(t.outputTokens))}</td>
          <td class="num">${renderPeakBadge(t.promptTokens)}</td>
          <td class="num">${escapeHtml(fmtPct(t.cacheHitRate))}</td>
        </tr>`
      )
      .join('');

    const truncatedNote = detail.truncatedTurns
      ? `<p class="panel-desc">该对话共 ${detail.totalTurns} 轮，仅展示最近 ${turns.length} 轮。</p>`
      : '';

    $('drawer-body').innerHTML = `
      <div class="drawer-kpis">
        <div class="mini-kpi"><div class="mini-kpi-label">总 Token</div><div class="mini-kpi-val">${escapeHtml(fmtCompact(s.totalTokens))}</div></div>
        <div class="mini-kpi"><div class="mini-kpi-label">新增输入</div><div class="mini-kpi-val">${escapeHtml(fmtCompact(s.inputTokens))}</div></div>
        <div class="mini-kpi"><div class="mini-kpi-label">输出</div><div class="mini-kpi-val">${escapeHtml(fmtCompact(s.outputTokens))}</div></div>
        <div class="mini-kpi"><div class="mini-kpi-label">峰值 / 命中率</div><div class="mini-kpi-val">${escapeHtml(fmtCompact(s.peakContextTokens))} · ${escapeHtml(fmtPct(s.cacheHitRate))}</div></div>
      </div>
      <div class="drawer-section">
        <h3>上下文窗口增长曲线 (input + cache_read)</h3>
        ${renderContextChart(turns)}
      </div>
      <div class="drawer-section">
        <h3>模型构成</h3>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">${modelChips || '<span class="panel-desc">无</span>'}</div>
      </div>
      <div class="drawer-section">
        <h3>逐轮明细（最新在上）</h3>
        ${truncatedNote}
        <div class="turns-scroll">
          <table class="data-table turns-table">
            <thead>
              <tr>
                <th>Step</th>
                <th>时间</th>
                <th>类型</th>
                <th>模型</th>
                <th class="num">新增输入</th>
                <th class="num">缓存读取</th>
                <th class="num">输出</th>
                <th class="num">上下文</th>
                <th class="num">命中率</th>
              </tr>
            </thead>
            <tbody>${turnRows || '<tr><td colspan="9" class="empty-cell">无明细</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    `;
  } catch (err) {
    $('drawer-body').innerHTML = `<div class="empty-state">加载失败: ${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
  }
}

function showSyncFeedback(kind: 'ok' | 'err' | null, text = ''): void {
  const el = $('sync-feedback');
  el.classList.remove('hidden', 'ok', 'err');
  if (!kind) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.classList.add(kind);
  el.textContent = text;
}

function openSyncModal(): void {
  const sync = state.report?.syncStatus;
  const devices = state.report?.availableDevices || [];

  ($('sync-device-name') as HTMLInputElement).value = sync?.deviceName || '';
  ($('sync-dir-input') as HTMLInputElement).value = sync?.syncDir || '';
  ($('sync-redact-titles') as HTMLInputElement).checked = Boolean(sync?.redactTitles);
  ($('sync-auto') as HTMLInputElement).checked = sync ? sync.autoSync : true;
  ($('sync-disable-btn') as HTMLButtonElement).classList.toggle('hidden', !sync?.enabled);

  const suggWrap = $('sync-suggestions');
  const suggested = sync?.suggestedDirs || [];
  if (suggested.length > 0) {
    suggWrap.innerHTML = suggested
      .map((dir) => `<button type="button" class="suggest-btn" data-dir="${escapeHtml(dir)}">填入: ${escapeHtml(dir)}</button>`)
      .join('');
    suggWrap.querySelectorAll<HTMLButtonElement>('.suggest-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ($('sync-dir-input') as HTMLInputElement).value = btn.dataset.dir || '';
      });
    });
  } else {
    suggWrap.innerHTML = '';
  }

  const listWrap = $('sync-device-list');
  if (devices.length === 0) {
    listWrap.innerHTML = '<div class="field-hint">暂无设备信息</div>';
  } else {
    listWrap.innerHTML = devices
      .map(
        (d) => `<div class="sync-device-row">
          <div class="sync-device-row-left">
            <span class="pill ${d.isLocal ? 'pill-ok' : 'pill-device'}">${d.isLocal ? '本机' : '远端'}</span>
            <span class="sync-device-row-name">${escapeHtml(d.deviceName)}</span>
            <span class="pill pill-neutral">${escapeHtml(platformLabel(d.platform))}</span>
          </div>
          <span class="field-hint mono">${escapeHtml(d.lastSyncedAt ? fmtTimeShort(d.lastSyncedAt, state.filters.timeZone) : '未导出')}</span>
        </div>`
      )
      .join('');
  }

  const sshWrap = $('sync-ssh-status');
  const sshBox = $('sync-ssh-box');
  if (sync?.sshPeer?.host) {
    sshWrap.classList.remove('hidden');
    const sp = sync.sshPeer;
    const badge = sp.lastError
      ? '<span class="pill pill-warn">离线/异常</span>'
      : sp.enabled
        ? '<span class="pill pill-ok">已启用</span>'
        : '<span class="pill pill-neutral">已暂停</span>';
    const rightText = sp.lastError
      ? escapeHtml(sp.lastError)
      : sp.lastSuccessAt
        ? `上次同步 ${escapeHtml(fmtTimeShort(sp.lastSuccessAt, state.filters.timeZone))}`
        : '等待首次同步';
    sshBox.innerHTML = `<div class="sync-device-row-left">
      ${badge}
      <span class="sync-device-row-name mono">${escapeHtml(sp.host)}</span>
      <span class="pill pill-neutral">${escapeHtml(platformLabel(sp.platform))}</span>
    </div>
    <span class="field-hint">${rightText}</span>`;
  } else {
    sshWrap.classList.add('hidden');
    sshBox.innerHTML = '';
  }

  if (sync?.error) {
    showSyncFeedback('err', sync.error);
  } else if (sync?.sshPeer?.lastError) {
    showSyncFeedback('err', sync.sshPeer.lastError);
  } else {
    showSyncFeedback(null);
  }

  $('sync-backdrop').classList.remove('hidden');
  $('sync-modal').classList.remove('hidden');
}

function closeSyncModal(): void {
  $('sync-backdrop').classList.add('hidden');
  $('sync-modal').classList.add('hidden');
}

async function submitSyncConfig(disable = false): Promise<void> {
  const saveBtn = $('sync-save-btn') as HTMLButtonElement;
  const disableBtn = $('sync-disable-btn') as HTMLButtonElement;
  saveBtn.disabled = true;
  disableBtn.disabled = true;
  showSyncFeedback(null);

  const deviceName = ($('sync-device-name') as HTMLInputElement).value.trim();
  const syncDir = disable ? '' : ($('sync-dir-input') as HTMLInputElement).value.trim();
  const redactTitles = ($('sync-redact-titles') as HTMLInputElement).checked;
  const autoSync = ($('sync-auto') as HTMLInputElement).checked;

  try {
    const res = await app.callServerTool({
      name: 'configure_token_sync',
      arguments: {
        deviceName,
        syncDir,
        redactTitles,
        autoSync,
        syncNow: !disable && Boolean(syncDir),
      },
    });
    const payload = res.structuredContent as unknown as {
      ok?: boolean;
      error?: string;
      syncStatus?: SyncStatus;
      report?: UsageReport;
    };
    if (!payload || payload.ok === false) {
      showSyncFeedback('err', payload?.error || '保存失败，请检查同步目录权限。');
      return;
    }

    if (payload.report && payload.report.summary) {
      // Refresh with active user filters so view stays consistent
      void fetchReport();
    } else {
      void fetchReport();
    }
    showSyncFeedback(
      'ok',
      disable
        ? '已关闭多设备同步。'
        : `已保存并同步！当前发现 ${payload.syncStatus?.remoteDeviceCount || 0} 台远端设备。`
    );
    window.setTimeout(() => closeSyncModal(), 650);
  } catch (err) {
    showSyncFeedback('err', `调用失败: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    saveBtn.disabled = false;
    disableBtn.disabled = false;
  }
}

async function fetchReport(forceSync = false): Promise<void> {
  const seq = ++state.requestSeq;
  setLoading(true);
  showError(null);
  syncControlsFromFilters();

  const args: Record<string, unknown> = {
    range: state.filters.range,
    device: state.filters.device,
    model: state.filters.model,
    workspace: state.filters.workspace,
    includeSubagents: state.filters.includeSubagents,
    includeCheckpoints: state.filters.includeCheckpoints,
    sortBy: state.filters.sortBy,
  };
  if (state.filters.search) args.search = state.filters.search;
  if (state.filters.timeZone) args.timeZone = state.filters.timeZone;
  if (forceSync) args.forceSync = true;

  try {
    const res = await app.callServerTool({
      name: 'get_token_usage',
      arguments: args,
    });
    if (seq !== state.requestSeq) return;
    const payload = res.structuredContent as unknown as UsageReport | undefined;
    if (payload && payload.summary) {
      state.hasReceivedInitialResult = true;
      renderReport(payload);
    } else {
      showError('服务端返回了空的统计结果。');
    }
  } catch (err) {
    if (seq !== state.requestSeq) return;
    showError(`查询失败: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (seq === state.requestSeq) {
      setLoading(false);
    }
  }
}

function bindEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.range as RangeKey | undefined;
      if (!next || next === state.filters.range) return;
      state.filters.range = next;
      void fetchReport();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-chart-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.chartMode as ChartMode | undefined;
      if (!next || next === state.chartMode) return;
      state.chartMode = next;
      syncControlsFromFilters();
      if (state.report) renderDailyChart(state.report.daily);
    });
  });

  $('refresh-btn').addEventListener('click', () => {
    void fetchReport(true);
  });

  $('sync-btn').addEventListener('click', openSyncModal);
  $('sync-close').addEventListener('click', closeSyncModal);
  $('sync-cancel-btn').addEventListener('click', closeSyncModal);
  $('sync-backdrop').addEventListener('click', closeSyncModal);
  $('sync-save-btn').addEventListener('click', () => void submitSyncConfig(false));
  $('sync-disable-btn').addEventListener('click', () => void submitSyncConfig(true));

  $('device-select').addEventListener('change', (ev) => {
    state.filters.device = (ev.target as HTMLSelectElement).value || 'all';
    void fetchReport();
  });

  $('model-select').addEventListener('change', (ev) => {
    state.filters.model = (ev.target as HTMLSelectElement).value || 'all';
    void fetchReport();
  });

  $('clear-model-btn').addEventListener('click', () => {
    state.filters.model = 'all';
    ($('model-select') as HTMLSelectElement).value = 'all';
    void fetchReport();
  });

  $('workspace-select').addEventListener('change', (ev) => {
    state.filters.workspace = (ev.target as HTMLSelectElement).value || 'all';
    void fetchReport();
  });

  $('toggle-subagents').addEventListener('change', (ev) => {
    state.filters.includeSubagents = (ev.target as HTMLInputElement).checked;
    void fetchReport();
  });

  $('toggle-checkpoints').addEventListener('change', (ev) => {
    state.filters.includeCheckpoints = (ev.target as HTMLInputElement).checked;
    void fetchReport();
  });

  $('sort-select').addEventListener('change', (ev) => {
    state.filters.sortBy = (ev.target as HTMLSelectElement).value as SortKey;
    void fetchReport();
  });

  $('search-input').addEventListener('input', (ev) => {
    const val = (ev.target as HTMLInputElement).value.trim();
    if (state.searchTimer !== null) window.clearTimeout(state.searchTimer);
    state.searchTimer = window.setTimeout(() => {
      state.filters.search = val;
      void fetchReport();
    }, 180);
  });

  $('drawer-close').addEventListener('click', closeDrawer);
  $('drawer-backdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeDrawer();
      closeSyncModal();
    }
  });
}

// Register MCP App handlers BEFORE app.connect() so no notification is missed.
app.ontoolinput = ({ arguments: args }) => {
  if (args && typeof args === 'object') {
    const a = args as Record<string, unknown>;
    if (typeof a.range === 'string' && ['today', '7d', '30d', 'all'].includes(a.range)) {
      state.filters.range = a.range as RangeKey;
    }
    if (typeof a.device === 'string') state.filters.device = a.device;
    if (typeof a.model === 'string') state.filters.model = a.model;
    if (typeof a.workspace === 'string') state.filters.workspace = a.workspace;
    if (typeof a.includeSubagents === 'boolean') state.filters.includeSubagents = a.includeSubagents;
    if (typeof a.includeCheckpoints === 'boolean') state.filters.includeCheckpoints = a.includeCheckpoints;
    if (typeof a.search === 'string') state.filters.search = a.search;
    if (typeof a.sortBy === 'string' && ['total', 'input', 'output', 'peakContext', 'lastActive'].includes(a.sortBy)) {
      state.filters.sortBy = a.sortBy as SortKey;
    }
    if (typeof a.timeZone === 'string' && a.timeZone) state.filters.timeZone = a.timeZone;
    syncControlsFromFilters();
  }
  setLoading(true);
};

app.ontoolresult = (result) => {
  const payload = result?.structuredContent as unknown as UsageReport | undefined;
  if (payload && payload.summary) {
    state.hasReceivedInitialResult = true;
    state.filters = {
      range: payload.filters.range,
      device: payload.filters.device || 'all',
      model: payload.filters.model,
      workspace: payload.filters.workspace,
      includeSubagents: payload.filters.includeSubagents,
      includeCheckpoints: payload.filters.includeCheckpoints,
      search: payload.filters.search || '',
      sortBy: payload.filters.sortBy,
      timeZone: payload.timeZone,
    };
    setLoading(false);
    renderReport(payload);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.timeZone && !state.filters.timeZone) {
    state.filters.timeZone = ctx.timeZone;
  }
};

async function init(): Promise<void> {
  bindEvents();
  syncControlsFromFilters();

  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx?.timeZone && !state.filters.timeZone) {
      state.filters.timeZone = ctx.timeZone;
    }
  } catch (err) {
    showError(`连接宿主失败: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  window.setTimeout(() => {
    if (!state.hasReceivedInitialResult) {
      void fetchReport();
    }
  }, 300);
}

void init();
