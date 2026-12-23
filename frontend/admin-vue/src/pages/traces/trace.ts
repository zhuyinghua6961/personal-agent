export const tracePath = '/v1/admin/conversation-traces';
export const missing = '未记录';
export const channelLabel = (channel: Turn['channel']) => channel === 'qq' ? 'QQ' : channel === 'desktop' ? '桌面本地' : '网页';

export const states: Record<string, string> = {
  queued: '排队中', generating: '执行中', completed: '已完成', running: '进行中', failed: '失败', cancelled: '已取消', timeout: '超时',
};
export const statusLabel = (status?: string | null) => status ? states[status] ?? status : missing;
export const statusTone = (status: string) => status === 'failed' ? 'red' : status === 'completed' ? 'green' : 'amber';

export interface Turn {
  id: string;
  accountId: string;
  channel?: 'web' | 'qq' | 'desktop';
  conversationId: string;
  status: string;
  queuedAt: string;
  query: string;
  answer: string;
  userMessageId?: string;
  assistantMessageId?: string;
}

interface Step {
  stepKey?: string;
  id: string;
  kind: string;
  status: string;
  providerId?: string | null;
  modelId?: string | null;
  summary?: string | null;
  activity?: { localCallId?: string; localTrace?: unknown[]; mcp?: { name?: string; tool?: string; mode?: string; phase?: string; confirmation?: string; httpStatus?: number; retryAt?: string; resultCount?: number; requestId?: string; sourceTurnId?: string } };
  errorCode?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
}

export interface TurnDetail extends Omit<Turn, 'accountId'> {
  cursor: string;
  number: number;
  failureCode?: string | null;
  steps: Step[];
  localCalls?: { callId: string; tool: string; expiresAt: string; status?: string; code?: string; trace?: unknown[] }[];
}

export type Lane = 'user' | 'model' | 'tool';
export const lanes: { id: Lane; label: string }[] = [
  { id: 'user', label: '用户输入' }, { id: 'model', label: '模型' }, { id: 'tool', label: '工具' },
];

const stepLabels: Record<string, string> = {
  delivery: 'QQ 投递', skill: '技能', harness: '本轮编排', agent_finalize: '子 Agent 收尾', web_evidence: '采用网页资料', compression: '压缩对话历史', answer: '撰写回答',
  retry: '重试', queue: '排队', model: '问答模型', intent: '意图识别', ocr: 'OCR', vision: '图片理解', tool: '基础工具',
  mcp_tool: 'MCP 工具', mcp_confirmation: 'MCP 调用确认', document: '文档解析', web_search: '网页搜索', web_fetch: '网页读取', reasoning: '公开推理状态', fallback: '切换备用模型',
};
const modelSteps = new Set(['model', 'intent', 'reasoning', 'fallback', 'retry', 'queue', 'compression', 'answer']);

export interface TraceEvent {
  id: string;
  lane: Lane;
  type: 'query' | 'step' | 'answer';
  label: string;
  text?: string | null;
  status?: string;
  messageId?: string;
  start?: string | null;
  finish?: string | null;
  duration?: number | null;
  step?: Step;
  errorCode?: string | null;
}

export function timeValue(raw?: string | null) {
  const value = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(value) ? value : undefined;
}

const dateFormat = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const preciseDateFormat = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  fractionalSecondDigits: 3, hourCycle: 'h23',
});
export const dateTime = (raw?: string | null, precise = false) => {
  const value = timeValue(raw);
  return value === undefined ? missing : (precise ? preciseDateFormat : dateFormat).format(value);
};
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
export function durationLabel(value?: number | null) {
  if (value == null) return missing;
  return value < 1000 ? numberFormat.format(value) + '\u00a0ms' : numberFormat.format(value / 1000) + '\u00a0s';
}

export function turnEvents(turn: Turn, detail?: TurnDetail): TraceEvent[] {
  const source = detail ?? turn;
  const query: TraceEvent = {
    id: turn.id + '-query', lane: 'user', type: 'query', label: '用户提问',
    text: source.query, messageId: source.userMessageId, start: turn.queuedAt,
  };
  const localCalls = new Map(detail?.localCalls?.map(call => [call.callId, call]));
  const steps: TraceEvent[] = (detail?.steps ?? []).map(step => ({
    id: turn.id + '-step-' + step.id, lane: modelSteps.has(step.kind) ? 'model' : 'tool', type: 'step',
    label: step.activity?.mcp?.name && step.activity.mcp.tool ? step.activity.mcp.name + ' · ' + step.activity.mcp.tool : stepLabels[step.kind] ?? step.kind, text: step.summary, status: step.errorCode === 'TURN_CANCELLED' ? 'cancelled' : step.status,
    start: step.startedAt, finish: step.finishedAt, duration: step.durationMs, errorCode: step.errorCode, step,
  }));
  for (const event of steps) {
    const step = event.step!;
    const callId = step.activity?.localCallId ?? step.stepKey?.replace(/^agent-tool:/, '');
    const call = callId && localCalls.get(callId);
    if (!call) continue;
    localCalls.delete(call.callId);
    event.label = call.tool;
    step.activity = { ...step.activity, localCallId: call.callId, localTrace: call.trace ?? step.activity?.localTrace };
  }
  for (const call of localCalls.values()) {
    steps.push({ id: turn.id + '-local-' + call.callId, type: 'step', lane: 'tool', label: call.tool,
      status: call.status ?? (turn.status === 'generating' ? 'running' : 'interrupted'), errorCode: call.code,
      step: { id: call.callId, status: call.status ?? 'interrupted', kind: call.tool,
        activity: { localCallId: call.callId, localTrace: call.trace } } });
  }
  // Keep untimed steps in their recorded positions and sort the timed steps by start.
  const timed = steps.filter(event => timeValue(event.start) !== undefined)
    .sort((a, b) => timeValue(a.start)! - timeValue(b.start)!);
  let timedIndex = 0;
  const ordered = steps.map(event => timeValue(event.start) === undefined ? event : timed[timedIndex++]);
  const answer: TraceEvent = {
    id: turn.id + '-answer', lane: 'model', type: 'answer', label: '助手回答', text: source.answer,
    messageId: source.assistantMessageId, status: source.status, errorCode: detail?.failureCode,
  };
  return [query, ...ordered, answer];
}

export function eventSearchText(event: TraceEvent, turn: Turn) {
  return [event.label, event.text, event.step?.kind, event.step?.modelId, event.step?.providerId, event.errorCode,
    event.status && statusLabel(event.status), event.messageId, event.step?.id, turn.id, turn.conversationId]
    .filter(Boolean).join('\n').toLocaleLowerCase();
}
