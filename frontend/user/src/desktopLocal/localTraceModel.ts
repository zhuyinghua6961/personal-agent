import type { CommandEnd, ExecutionKind, ExecutionState, LocalExecution, LocalModelStatus, LocalTurn } from './contract';
import {
  browserFailureInfo, formatWebSourceHost, formatWebSourceTarget, isRedundantWebResultCount,
} from '../webSourceFormat.ts';

export type TraceAttempt = {
  id: string;
  model?: LocalModelStatus;
  allSteps: LocalExecution[];
  visibleSteps: LocalExecution[];
  segments: TraceSegment[];
  usage?: { inputTokens?: number; outputTokens?: number };
};

export type TraceSegment =
  | { kind: 'commentary'; step: LocalExecution; text: string }
  | { kind: 'group'; title: string; collapsible: boolean; steps: LocalExecution[]; parallel?: boolean; batchId?: string };

export type StepVisualKind =
  | 'reasoning'
  | 'command'
  | 'list'
  | 'search'
  | 'read'
  | 'write'
  | 'delete'
  | 'network'
  | 'skills'
  | 'mcp'
  | 'tool'
  | 'fallback'
  | 'model';

const number = new Intl.NumberFormat('zh-CN');
const secondsFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const internalModelStages = new Set(['intent', 'harness', 'model', 'answer']);

const fileActionLabels: Record<string, string> = {
  list: '列出目录',
  search: '查找文件',
  read: '读取文件',
  create: '新建文件',
  modify: '修改文件',
  overwrite: '覆盖文件',
  delete: '删除文件',
};

const stateLabels: Record<ExecutionState, string> = {
  started: '计划',
  pending: '待审批',
  allowed: '已允许',
  running: '进行中',
  stopping: '停止中',
  succeeded: '已完成',
  failed: '失败',
  denied: '已拒绝',
  expired: '审批已过期',
  cancelled: '已取消',
  interrupted: '已中断',
};

const endLabels: Record<CommandEnd, string> = {
  exited: '已完成',
  nonzero: '非零退出',
  signalled: '信号终止',
  timeout: '已超时',
  cancelled: '已取消',
  'launch-failed': '未启动',
  'sandbox-blocked': '沙箱拦截',
  'sandbox-unavailable': '沙箱不可用',
  'workspace-invalid': '工作区失效',
  interrupted: '已中断',
  'cleanup-unconfirmed': '进程清理未确认',
};

export function formatTraceDuration(ms?: number): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  const clamped = Math.max(0, Math.round(ms));
  if (clamped < 1000) return `${number.format(clamped)} 毫秒`;
  if (clamped < 60_000) return `${secondsFmt.format(clamped / 1000)} 秒`;
  const totalSeconds = Math.round(clamped / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) {
    return [hours + ' 小时', minutes ? minutes + ' 分' : '', secs ? secs + ' 秒' : ''].filter(Boolean).join(' ');
  }
  return secs ? `${minutes} 分 ${secs} 秒` : `${minutes} 分`;
}

export function isTraceActiveState(state: ExecutionState): boolean {
  return state === 'running' || state === 'pending' || state === 'started' || state === 'allowed' || state === 'stopping';
}

export function isReasoningStep(step: LocalExecution): boolean {
  return step.kind === 'reasoning'
    || step.call?.stage === 'reasoning'
    || (step.kind === 'model' && step.call?.name === 'reasoning');
}

export function isCommentaryStep(step: LocalExecution): boolean {
  return step.call?.stage === 'commentary';
}

export function isInternalPlumbingStep(step: LocalExecution): boolean {
  if (isReasoningStep(step) || isCommentaryStep(step)) return false;
  if (step.kind !== 'model') return false;
  if (step.command || step.targets.length > 0 || step.artifacts.length > 0) return false;
  if (step.call?.sources?.length || step.call?.references?.length || step.call?.code) return false;
  if (['failed', 'denied', 'expired', 'cancelled', 'interrupted', 'pending'].includes(step.state)) return false;
  const stage = step.call?.stage ?? step.call?.name;
  if (stage === 'tool' || stage === 'fallback') return false;
  return !stage || internalModelStages.has(stage) || stage.includes('/');
}

export function listTraceAttempts(turn: LocalTurn, records: LocalExecution[]): TraceAttempt[] {
  const attempts = new Map<string, { id: string; model?: LocalModelStatus; allSteps: LocalExecution[] }>();
  const byId = new Map(records.map((record) => [record.id, record]));
  const localCalls = new Set(records.flatMap((record) => {
    const id = record.modelCallId ?? (record.command && record.call?.id);
    return id ? [record.attemptId + '/' + id] : [];
  }));
  const linked = new Set(records.flatMap((record) => {
    if (!record.call || record.targets.length || record.command) return [];
    const explicit = record.call.executionId && byId.get(record.call.executionId);
    const sameAttempt = explicit && explicit.id !== record.id && explicit.attemptId === record.attemptId;
    const sameCall = record.call.id && localCalls.has(record.attemptId + '/' + record.call.id);
    return sameAttempt || sameCall ? [record.id] : [];
  }));
  for (const record of records) {
    if (linked.has(record.id)) continue;
    const id = record.attemptId ?? record.id;
    let attempt = attempts.get(id);
    if (!attempt) attempts.set(id, attempt = { id, allSteps: [] });
    attempt.allSteps.push(record);
  }
  for (const model of turn.modelAttempts ?? (turn.modelRun ? [turn.modelRun] : [])) {
    const attempt = attempts.get(model.id);
    if (attempt) attempt.model = model;
    else attempts.set(model.id, { id: model.id, model, allSteps: [] });
  }
  return [...attempts.values()]
    .sort((a, b) => (attemptStart(a) ?? '').localeCompare(attemptStart(b) ?? ''))
    .map((attempt) => {
      const visibleSteps = attempt.allSteps.filter((step) => !isInternalPlumbingStep(step));
      return {
        ...attempt,
        visibleSteps,
        segments: segmentTraceSteps(visibleSteps),
        usage: aggregateUsage(attempt.allSteps),
      };
    });
}

export function attemptStart(attempt: { model?: LocalModelStatus; allSteps: LocalExecution[] }): string | undefined {
  return attempt.model?.startedAt ?? attempt.allSteps[0]?.events[0]?.at;
}

export function attemptFinish(attempt: { model?: LocalModelStatus; allSteps: LocalExecution[] }): string | undefined {
  return attempt.model?.finishedAt ?? attempt.allSteps.map(({ events }) => events.at(-1)?.at ?? '').sort().at(-1);
}

export function traceAttemptState(attempt: { model?: LocalModelStatus; allSteps: LocalExecution[] }): ExecutionState {
  if (attempt.allSteps.some(({ state }) => state === 'pending')) return 'pending';
  if (attempt.allSteps.some(({ state }) => state === 'stopping')) return 'stopping';
  if (attempt.model) return attempt.model.status;
  if (attempt.allSteps.some(({ state }) => state === 'running')) return 'running';
  if (attempt.allSteps.some(({ state }) => state === 'started' || state === 'allowed')) return 'started';
  return attempt.allSteps.find(({ command }) => command)?.state ?? attempt.allSteps.at(-1)?.state ?? 'succeeded';
}

function aggregateUsage(steps: LocalExecution[]): { inputTokens?: number; outputTokens?: number } | undefined {
  let input = 0;
  let output = 0;
  let hasInput = false;
  let hasOutput = false;
  for (const step of steps) {
    const usage = step.call?.usage;
    if (!usage) continue;
    if (typeof usage.inputTokens === 'number') {
      input += usage.inputTokens;
      hasInput = true;
    }
    if (typeof usage.outputTokens === 'number') {
      output += usage.outputTokens;
      hasOutput = true;
    }
  }
  if (!hasInput && !hasOutput) return undefined;
  return {
    ...(hasInput && { inputTokens: input }),
    ...(hasOutput && { outputTokens: output }),
  };
}

export function segmentTraceSteps(steps: LocalExecution[]): TraceSegment[] {
  const segments: TraceSegment[] = [];
  let bucket: LocalExecution[] = [];

  const batchMembers = new Map<string, LocalExecution[]>();
  for (const step of steps) {
    if (!step.batchId) continue;
    const list = batchMembers.get(step.batchId);
    if (list) list.push(step);
    else batchMembers.set(step.batchId, [step]);
  }
  const emittedBatches = new Set<string>();

  const flush = () => {
    if (!bucket.length) return;
    const onlyReasoning = bucket.every(isReasoningStep);
    segments.push({
      kind: 'group',
      title: describeGroup(bucket),
      collapsible: !onlyReasoning || bucket.length > 1,
      steps: bucket,
    });
    bucket = [];
  };

  for (const step of steps) {
    if (isCommentaryStep(step)) {
      flush();
      const text = (step.call?.summary ?? step.call?.result ?? '').trim();
      if (text) segments.push({ kind: 'commentary', step, text });
      continue;
    }
    if (step.batchId && (batchMembers.get(step.batchId)?.length ?? 0) >= 2) {
      if (emittedBatches.has(step.batchId)) continue;
      emittedBatches.add(step.batchId);
      flush();
      const groupSteps = [...batchMembers.get(step.batchId)!].sort(
        (a, b) => (a.batchIndex ?? 0) - (b.batchIndex ?? 0),
      );
      segments.push({
        kind: 'group',
        title: describeParallelBatch(groupSteps),
        collapsible: true,
        parallel: true,
        batchId: step.batchId,
        steps: groupSteps,
      });
      continue;
    }
    bucket.push(step);
  }
  flush();
  return segments;
}

function describeParallelBatch(steps: LocalExecution[]): string {
  const commandCount = steps.filter((step) => step.kind === 'command').length;
  const fileCount = steps.filter((step) => step.kind === 'list' || step.kind === 'search' || step.kind === 'read').length;
  const activeCount = steps.filter((step) => isTraceActiveState(step.state)).length;
  const doneCount = steps.length - activeCount;

  const subject = commandCount === steps.length
    ? `${steps.length} 条命令`
    : fileCount === steps.length
      ? `${steps.length} 项文件读取`
      : commandCount > 0 && fileCount > 0
        ? `${steps.length} 项只读操作（${commandCount} 条命令 · ${fileCount} 项文件）`
        : `${steps.length} 项只读操作`;

  return activeCount > 0
    ? `并行执行 ${subject}（${doneCount} 已完成 · ${activeCount} 进行中）`
    : `并行执行了 ${subject}`;
}

function describeGroup(steps: LocalExecution[]): string {
  const nonReasoning = steps.filter((step) => !isReasoningStep(step));
  if (!nonReasoning.length) return '思考过程';
  const hasCommand = nonReasoning.some((step) => step.kind === 'command');
  const hasFileRead = nonReasoning.some((step) => step.kind === 'list' || step.kind === 'search' || step.kind === 'read');
  const hasFileWrite = nonReasoning.some((step) =>
    step.kind === 'create' || step.kind === 'modify' || step.kind === 'overwrite' || step.kind === 'delete');
  const hasFile = hasFileRead || hasFileWrite;
  const hasNetwork = nonReasoning.some((step) => step.kind === 'network');
  const hasMcp = nonReasoning.some((step) => step.kind === 'mcp');
  const hasSkills = nonReasoning.some((step) => step.kind === 'skills');

  const categories = [hasCommand, hasFile, hasNetwork, hasMcp, hasSkills].filter(Boolean).length;
  if (categories === 1) {
    if (hasCommand) return '执行了命令';
    if (hasFile) return hasFileWrite ? '操作了文件' : '查阅了文件';
    if (hasNetwork) return '查阅了网页';
    if (hasMcp) return '调用了 MCP 工具';
    if (hasSkills) return '使用了技能';
  }
  if (categories === 2 && hasCommand && hasFile) return '执行了命令与文件操作';
  return `执行了 ${nonReasoning.length} 项操作`;
}

export function relativeWorkspacePath(targetPath: string, workspacePath: string | null): string {
  if (!workspacePath) return targetPath;
  const normalizedRoot = workspacePath.replace(/[\\/]+$/u, '');
  if (!normalizedRoot) return targetPath;
  if (targetPath === normalizedRoot) return '.';
  if (targetPath.startsWith(normalizedRoot + '/') || targetPath.startsWith(normalizedRoot + '\\')) {
    return targetPath.slice(normalizedRoot.length + 1);
  }
  return targetPath;
}

function firstLine(text?: string): string {
  if (!text) return '';
  return text.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? '';
}

function baseName(executable: string): string {
  return executable.replace(/^.*[\\/]/u, '') || executable;
}

export function readableCommandSummary(step: LocalExecution, workspacePath: string | null): string {
  const spec = step.command?.spec;
  if (spec) {
    const relInput = spec.input ? relativeWorkspacePath(spec.input, workspacePath) : '';
    switch (spec.tool) {
      case 'mcp_list':
        return `列出本机 MCP 工具 (${relInput || '.'})`;
      case 'mcp_call':
        return `${spec.mcp?.name ?? 'MCP 工具'}${relInput ? ` (${relInput})` : ''}`;
      case 'npm_test':
        return 'npm test';
      case 'npm_build':
        return 'npm run build';
      case 'npm_script':
        return `npm run ${spec.input}`;
      case 'node_script':
        return `node ${relInput}`;
      case 'git_status':
        return 'git status';
      case 'git_diff':
        return relInput && relInput !== '.' ? `git diff ${relInput}` : 'git diff';
      case 'rg':
        return ['rg', spec.query ? JSON.stringify(spec.query) : '', relInput].filter(Boolean).join(' ');
      case 'read':
        return `cat ${relInput}`;
      case 'count':
        return `wc -c ${relInput}`;
      case 'uppercase':
        return `tr a-z A-Z < ${relInput}`;
      case 'match':
        return ['grep -F', spec.query ? JSON.stringify(spec.query) : '', relInput].filter(Boolean).join(' ');
      case 'wait':
        return `sleep ${spec.input}s`;
      case 'date':
        return 'date';
      case 'bash_readonly': {
        const line = firstLine(spec.command) || 'bash';
        const cmd = line.length > 96 ? line.slice(0, 96) + '…' : line;
        const prefix = relInput && relInput !== '.' ? `[${relInput}] ` : '';
        return spec.label ? `${spec.label} · ${prefix}${cmd}` : `${prefix}${cmd}`;
      }
      case 'probe':
        return '检查沙箱写入阻断';
    }
  }
  const process = step.command?.process;
  if (process?.executable) {
    const cleanArgs = (process.args ?? []).map((arg) => {
      const cleaned = relativeWorkspacePath(arg, workspacePath);
      return /^[\w./-]+$/u.test(cleaned) ? cleaned : JSON.stringify(cleaned);
    });
    return [baseName(process.executable), ...cleanArgs].join(' ');
  }
  return step.call?.summary ?? step.call?.name ?? '';
}

export function describeTraceStep(step: LocalExecution, workspacePath: string | null): {
  visualKind: StepVisualKind;
  action: string;
  summary: string;
  monoSummary: boolean;
} {
  if (isReasoningStep(step)) {
    return {
      visualKind: 'reasoning',
      action: '思考',
      summary: firstLine(step.call?.summary ?? step.call?.result),
      monoSummary: false,
    };
  }
  if (step.kind === 'command') {
    const customSummary = step.call?.summary ? firstLine(step.call.summary) : '';
    const spec = step.command?.spec;
    const action = spec?.tool === 'mcp_list' || spec?.tool === 'mcp_call'
      ? '本机 MCP'
      : spec?.tool === 'bash_readonly' ? '只读 Bash' : '运行命令';
    return {
      visualKind: 'command',
      action,
      summary: customSummary || readableCommandSummary(step, workspacePath),
      monoSummary: !customSummary && !(spec?.tool === 'bash_readonly' && Boolean(spec.label)),
    };
  }
  if (step.kind === 'list' || step.kind === 'search' || step.kind === 'read'
    || step.kind === 'create' || step.kind === 'modify' || step.kind === 'overwrite' || step.kind === 'delete') {
    const rawTarget = step.results[0]?.path ?? step.targets[0]?.path ?? '';
    const relTarget = rawTarget ? relativeWorkspacePath(rawTarget, workspacePath) : '';
    const suffix = step.targets.length > 1 ? ` 等 ${step.targets.length} 项` : '';
    const visualKind: StepVisualKind = step.kind === 'create' || step.kind === 'modify' || step.kind === 'overwrite'
      ? 'write' : step.kind;
    return {
      visualKind,
      action: fileActionLabels[step.kind],
      summary: step.call?.summary ? firstLine(step.call.summary) : relTarget + suffix,
      monoSummary: !step.call?.summary && Boolean(relTarget),
    };
  }
  if (step.kind === 'network') {
    const stage = step.call?.stage ?? step.call?.name;
    const action = stage === 'web_search' ? '搜索网页'
      : stage === 'web_fetch' ? '读取网页'
      : stage === 'web_browser' ? '浏览器读取'
      : stage === 'web_evidence' ? '采用网页资料' : '联网';
    const firstSource = step.call?.sources?.[0];
    const rawSummary = firstLine(step.call?.summary);
    const formattedSummary = rawSummary ? (formatWebSourceTarget(rawSummary) || rawSummary) : '';
    const cleanResult = isRedundantWebResultCount(stage, step.call?.result) ? '' : firstLine(step.call?.result);
    const failureText = step.state === 'failed' ? (browserFailureInfo(step.call?.code)?.message ?? '') : '';
    const sourceTitle = firstSource?.title || formatWebSourceTarget(firstSource?.url);
    const summary = sourceTitle
      || formattedSummary
      || failureText
      || cleanResult
      || (step.call?.name && !['web_search', 'web_fetch', 'web_browser', 'web_evidence'].includes(step.call.name) ? step.call.name : '');
    const monoSummary = !sourceTitle && Boolean(rawSummary && formatWebSourceTarget(rawSummary));
    return { visualKind: 'network', action, summary, monoSummary };
  }
  if (step.kind === 'skills') {
    const summary = [step.call?.name, firstLine(step.call?.summary)].filter(Boolean).join(' · ');
    return { visualKind: 'skills', action: '技能', summary, monoSummary: false };
  }
  if (step.kind === 'mcp') {
    const summary = [step.call?.name, firstLine(step.call?.summary)].filter(Boolean).join(' · ');
    return { visualKind: 'mcp', action: 'MCP', summary, monoSummary: false };
  }
  if (step.call?.stage === 'tool') {
    return {
      visualKind: 'tool',
      action: '运行工具',
      summary: [step.call?.name, firstLine(step.call?.summary)].filter(Boolean).join(' · '),
      monoSummary: false,
    };
  }
  if (step.call?.stage === 'fallback') {
    return {
      visualKind: 'fallback',
      action: '切换备用模型',
      summary: step.call?.name ?? '',
      monoSummary: false,
    };
  }
  return {
    visualKind: 'model',
    action: '调用模型',
    summary: step.call?.name ?? '',
    monoSummary: false,
  };
}

export function stepBadge(step: LocalExecution): { label: string; tone: 'active' | 'warning' | 'danger' | 'muted' } | null {
  const process = step.command?.process;
  if (process?.end && process.end !== 'exited') {
    const tone = process.end === 'cancelled' || process.end === 'interrupted' ? 'muted' : 'danger';
    return { label: endLabels[process.end] ?? stateLabels[step.state], tone };
  }
  if (step.call?.reused) return { label: '沿用上次结果', tone: 'muted' };
  if (step.kind === 'command' && !process?.startedAt && step.state === 'failed') {
    return { label: '未启动', tone: 'danger' };
  }
  if (step.results.some(({ code }) => code === 'POLICY_UNDECIDED')) {
    return { label: '权限拦截', tone: 'warning' };
  }
  if (step.state === 'pending') return { label: '待审批', tone: 'warning' };
  if (step.state === 'running' || step.state === 'started' || step.state === 'allowed' || step.state === 'stopping') {
    return { label: step.state === 'stopping' ? '停止中' : '进行中…', tone: 'active' };
  }
  if (step.state === 'failed') return { label: '失败', tone: 'danger' };
  if (step.state === 'denied' || step.state === 'expired' || step.state === 'cancelled' || step.state === 'interrupted') {
    return { label: stateLabels[step.state], tone: 'muted' };
  }
  return null;
}

export function traceHeaderText(state: ExecutionState, elapsedText: string | undefined, runningStep?: LocalExecution,
  workspacePath: string | null = null, activeSteps?: LocalExecution[]): string {
  if (state === 'stopping') return '正在停止…';
  if (state === 'pending') return elapsedText ? `等待审批，已用时 ${elapsedText}` : '等待审批';
  if (isTraceActiveState(state)) {
    if (activeSteps && activeSteps.length > 1) {
      const allCommands = activeSteps.every((step) => step.kind === 'command');
      const prefix = allCommands ? `正在并行运行 ${activeSteps.length} 条命令` : `正在并行执行 ${activeSteps.length} 项操作`;
      return elapsedText ? `${prefix}，已用时 ${elapsedText}` : `${prefix}…`;
    }
    const activeAction = runningStep ? describeTraceStep(runningStep, workspacePath).action : '思考';
    const browserHost = runningStep?.kind === 'network' && (runningStep.call?.stage ?? runningStep.call?.name) === 'web_browser'
      ? formatWebSourceHost(runningStep.call?.summary) : '';
    const prefix = activeAction === '思考' ? '思考中'
      : browserHost ? `正在${activeAction} ${browserHost}` : `正在${activeAction}`;
    return elapsedText ? `${prefix}，已用时 ${elapsedText}` : `${prefix}…`;
  }
  const verb = state === 'succeeded' ? '已完成'
    : state === 'failed' ? '执行失败'
    : state === 'cancelled' ? '已取消'
    : state === 'interrupted' ? '已中断'
    : stateLabels[state];
  return elapsedText ? `${verb}，用时 ${elapsedText}` : verb;
}

export function stepHasDetails(step: LocalExecution): boolean {
  const hasVisibleResult = Boolean(step.call?.result && !isRedundantWebResultCount(step.call.stage, step.call.result));
  return Boolean(
    step.command?.process
    || step.targets.length > 0
    || step.results.length > 0
    || step.change
    || step.artifacts.length > 0
    || hasVisibleResult
    || step.call?.summary
    || step.call?.code
    || step.call?.sources?.length
    || step.call?.references?.length
    || step.call?.usage
    || step.events.some(({ approval, message }) => Boolean(approval || message)),
  );
}

export const executionKindLabel: Record<ExecutionKind, string> = {
  list: '列出目录',
  search: '查找文件',
  read: '读取文件',
  create: '新建文件',
  modify: '修改文件',
  overwrite: '覆盖文件',
  delete: '删除文件',
  command: '运行命令',
  model: '调用模型',
  reasoning: '思考',
  network: '联网',
  skills: '技能',
  mcp: 'MCP',
};

export const executionStateLabel = stateLabels;
export const commandEndLabel = endLabels;
