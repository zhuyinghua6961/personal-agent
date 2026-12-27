import type { LocalExecution, LocalTurn, LocalWebSource } from './contract';

export type TokenUsageSummary = {
  input: number;
  output: number;
  total: number;
};

export type SessionArtifactItem = {
  path: string;
  name: string;
  execution: LocalExecution;
  index: number;
  kindLabel: string;
  at?: string;
};

export type SessionWebSourceItem = {
  key: string;
  turnId: string;
  turnIndex: number;
  source: LocalWebSource;
};

const artifactKindLabels: Partial<Record<LocalExecution['kind'], string>> = {
  create: '新建文件',
  modify: '修改文本',
  overwrite: '覆盖文件',
};

const effortLabels: Record<string, string> = {
  '': '默认',
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '极高',
};

export function formatEffortLabel(value: string): string {
  return effortLabels[value] ?? value;
}

export function formatRelativeTime(iso?: string, nowMs = Date.now()): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay}天`;
  if (diffDay < 30) return `${Math.floor(diffDay / 7)}周`;
  if (diffDay < 365) return `${Math.floor(diffDay / 30)}个月`;
  return `${Math.floor(diffDay / 365)}年`;
}

export function formatClockTime(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function formatCompactTokens(total: number): string {
  if (!Number.isFinite(total) || total <= 0) return '0';
  if (total < 1000) return String(Math.round(total));
  if (total < 1_000_000) {
    const k = total / 1000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  const m = total / 1_000_000;
  return `${m >= 100 ? Math.round(m) : Number(m.toFixed(1))}M`;
}

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function shortSessionId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 16) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

export function deriveSessionTitle(content: string, maxRunes = 24): string {
  const singleLine = content.replace(/\s+/gu, ' ').trim();
  if (!singleLine) return '新会话';
  const runes = Array.from(singleLine);
  if (runes.length <= maxRunes) return singleLine;
  return `${runes.slice(0, maxRunes).join('').trimEnd()}…`;
}

export function summarizeExecutionsUsage(records: LocalExecution[]): TokenUsageSummary | undefined {
  let input = 0;
  let output = 0;
  let found = false;
  for (const record of records) {
    const usage = record.call?.usage;
    if (!usage) continue;
    const rawIn = usage.inputTokens ?? usage.input_tokens;
    const rawOut = usage.outputTokens ?? usage.output_tokens;
    if (typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0) {
      input += rawIn;
      found = true;
    }
    if (typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0) {
      output += rawOut;
      found = true;
    }
  }
  if (!found || input + output === 0) return undefined;
  return { input, output, total: input + output };
}

export function workspaceShortLabel(workspacePath: string | null | undefined, fallback?: string): string {
  if (!workspacePath) return fallback ?? '未绑定工作区';
  const trimmed = workspacePath.replace(/[\\/]+$/u, '');
  if (!trimmed) return workspacePath;
  const parts = trimmed.split(/[\\/]/u).filter(Boolean);
  return parts.at(-1) ?? trimmed;
}

export function collectSessionArtifacts(
  turns: LocalTurn[],
  byTurn: Map<string, LocalExecution[]>,
): SessionArtifactItem[] {
  const byPath = new Map<string, SessionArtifactItem>();
  for (const turn of turns) {
    const records = byTurn.get(turn.id) ?? [];
    for (const execution of records) {
      if (execution.kind !== 'create' && execution.kind !== 'modify' && execution.kind !== 'overwrite') continue;
      const at = execution.events.at(-1)?.at ?? turn.modelRun?.finishedAt ?? turn.createdAt;
      const kindLabel = artifactKindLabels[execution.kind] ?? '文件产物';
      execution.artifacts.forEach(({ path, name }, index) => {
        byPath.set(path, { path, name, execution, index, kindLabel, at });
      });
    }
  }
  return Array.from(byPath.values());
}

function webSourceDedupKey(source: LocalWebSource): string {
  if (source.snapshotId) return 'snap:' + source.snapshotId;
  return 'url:' + source.url.split('#')[0];
}

function mergeWebSource(existing: LocalWebSource, incoming: LocalWebSource): LocalWebSource {
  return {
    ...existing,
    ...incoming,
    title: existing.title || incoming.title,
    url: existing.url || incoming.url,
    captureMethod: existing.captureMethod ?? incoming.captureMethod,
    kind: existing.kind ?? incoming.kind,
    fetchedAt: existing.fetchedAt ?? incoming.fetchedAt,
    clipped: existing.clipped ?? incoming.clipped,
    excerpted: existing.excerpted ?? incoming.excerpted,
    snapshotId: existing.snapshotId ?? incoming.snapshotId,
  };
}

export function collectTurnWebSources(turn: LocalTurn, records: LocalExecution[]): LocalWebSource[] {
  const byKey = new Map<string, LocalWebSource>();
  const add = (source: LocalWebSource) => {
    if (!source.url && !source.title) return;
    const key = webSourceDedupKey(source);
    const current = byKey.get(key);
    byKey.set(key, current ? mergeWebSource(current, source) : source);
  };

  for (const source of turn.modelRun?.webSources ?? []) {
    add(source);
  }
  for (const execution of records) {
    if (execution.kind !== 'network' || execution.call?.stage === 'web_search') continue;
    for (const source of execution.call?.sources ?? []) {
      if (source.snapshotId) add(source);
    }
  }
  return Array.from(byKey.values());
}

export function collectSessionWebSources(
  turns: LocalTurn[],
  byTurn: Map<string, LocalExecution[]>,
): SessionWebSourceItem[] {
  const byKey = new Map<string, SessionWebSourceItem>();
  turns.forEach((turn, idx) => {
    const turnSources = collectTurnWebSources(turn, byTurn.get(turn.id) ?? []);
    for (const source of turnSources) {
      const key = webSourceDedupKey(source);
      const previous = byKey.get(key);
      if (previous) byKey.delete(key);
      byKey.set(key, {
        key,
        turnId: turn.id,
        turnIndex: idx + 1,
        source: previous ? mergeWebSource(source, previous.source) : source,
      });
    }
  });
  return Array.from(byKey.values()).reverse();
}
