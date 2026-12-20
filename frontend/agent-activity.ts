export type AgentFileSource = { sessionId?: string; activityId?: string; messageId?: string; callId: string; format: string };
export type AgentThreadTarget = { sessionId: string; activityId?: string };

export type AgentActivity = {
  id: string; kind: string; at: string; taskId: string; version: number;
  sessionId: string; name: string; turnId: string; attemptId?: string;
  modelId?: string; source?: string; durationMs?: number;
  reportDetails?: { issues?: string[]; unresolved?: string[]; sources?: { callId: string; title: string }[] };
  artifact?: { id: string; name: string; format: string };
  status: string; goal?: string; report?: unknown; errorCode?: string; summary?: string; tool?: string; callId?: string;
};
export const agentStatuses: Record<string, string> = {
  queued: '排队中', running: '进行中', waiting_confirmation: '等待确认', stopping: '正在停止',
  completed: '已完成', failed: '失败', interrupted: '已中断',
};
export const agentActions: Record<string, string> = {
  create: '收到任务', wake: '唤醒后收到任务', update: '收到新版本', started: '开始执行',
  'tool.confirmation': '等待工具调用确认', 'tool.started': '正在调用工具', 'tool.completed': '工具返回结果',
  'skill.started': '正在运行技能', 'skill.completed': '技能已返回结果', 'skill.review_requested': '请求在主对话确认', 'skill.published': '文件已发布',
  'model.started': '正在决定下一步', 'model.completed': '模型已返回决策',
  'report.adopted': '主回答已采纳', 'report.started': '正在撰写报告', reasoning: '思考', completed: '提交报告', hint: '收到补充提示', retry: '排队重试', interrupt: '收到中断指令',
  failed: '执行失败', interrupted: '已中断', queued: '重新排队', superseded: '任务已替换',
  'attempt.resume_pending': '等待接续执行', 'attempt.resumed': '已接续执行',
  'attempt.interrupted': '本次尝试已中断', 'attempt.superseded': '旧版本尝试已结束',
};

export function latestAgentProgress(items: AgentActivity[]) {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (item.kind !== 'reasoning' || !item.callId) return true;
    if (seen.has(item.callId)) return false;
    seen.add(item.callId);
    return true;
  });
}

export function activeAgentStep(items: AgentActivity[]) {
  const newest = items[0];
  if (!newest || (newest.status !== 'running' && newest.status !== 'waiting_confirmation')) return undefined;
  const latestStep = items.find(({ kind }) => kind !== 'hint' && kind !== 'reasoning');
  return latestStep && ['model.started', 'tool.started', 'skill.started', 'report.started', 'tool.confirmation'].includes(latestStep.kind)
    ? latestStep : undefined;
}
