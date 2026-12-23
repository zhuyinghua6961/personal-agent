import { useEffect, useRef, useState } from 'react';
import type { CloudProject, ProjectSource } from './CloudProjects';
import type { MCPStep } from './MCP';
import { readEvents } from './sse.mjs';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export async function requireOk(response: Response) {
  if (response.ok) return response;
  const data = await response.json().catch(() => null);
  throw new ApiError(response.status, data?.error?.code, data?.error?.message ?? `HTTP ${response.status}`);
}

export type Request = (path: string, options?: RequestInit) => Promise<Response>;
export type Api = <T>(path: string, options?: RequestInit) => Promise<T>;
type UnreadResult = { messageId: string; status: 'completed' | 'failed' };
export type Summary = { id: string; title: string; updatedAt: string; pinned: boolean; archived: boolean;
  projectId?: string; projectReferenceEnabled?: boolean; activeStatus?: 'queued' | 'generating'; unreadResult?: UnreadResult };
export type SearchHit = {
  type: 'title' | 'message';
  conversationId: string;
  conversationTitle: string;
  conversationArchived: boolean;
  projectName?: string;
  snippet: string;
  time: string;
  messageId?: string;
  role?: 'user' | 'assistant';
};
export type SearchPage = { items: SearchHit[]; nextCursor: string | null };
type Status = 'queued' | 'generating' | 'completed' | 'failed';
type TurnError = { code: string; message: string };
export type WebSource = { url: string; title: string; hasText?: boolean; kind?: 'page_body' | 'search_summary'; clipped?: boolean;
  stepKey?: string; snapshotId?: string; fetchedAt?: string; excerpted?: boolean; citations?: { start: number; end: number }[] };
export type ContextBudget = { contextWindow: number; inputLimit: number; outputReserve: number; tokenizer: string;
  cacheHitTokens?: number; cacheMissTokens?: number; cacheWriteTokens?: number;
  inputTokensEstimate: number; inputTokensActual?: number; outputTokensActual?: number; submitted?: boolean;
  baseTokens?: number; historyTokens?: number; attachmentTokens?: number; webTokens?: number;
  compressionBeforeTokens?: number; summaryStatus?: string };
type WebActivity = {
  errorCode?: string;
  calls: { id: string; action: string; status: string; errorCode?: string }[];
  sources: WebSource[];
};
export type TurnStepAgent = { sessionId: string; taskId?: string; name: string; goal?: string; status: string; version?: number };
export type TurnStep = { id: string; stepKey?: string; kind: string; status: 'running' | 'completed' | 'failed';
  providerId?: string | null; modelId?: string | null; summary?: string | null; errorCode?: string | null;
  activity?: { agent?: TurnStepAgent; mcp?: MCPStep; skillStage?: string; tool?: string; inputSummary?: string; sourceRange?: string; resultSummary?: string; visualModel?: string; returnedCount?: number; usedCount?: number; sources?: WebSource[]; result?: string; retryOf?: string; beforeTokens?: number; afterTokens?: number } | null;
  startedAt: string; finishedAt?: string | null; durationMs?: number | null };
export type Skill = { id: string; version: string; name: string; description: string; inputHint: string; locked?: boolean };
export type SkillDraft = Pick<Skill, 'name' | 'description' | 'inputHint'> & { instructions: string };
export type TransformDraftSource = {
  alias: string;
  fileName?: string;
  sheet?: string;
  validRows?: number;
  excludedSummaryRows?: number[];
  excludedHiddenRows?: number;
};
export type TransformDraftMapping = {
  targetSheet: string;
  targetCol: string;
  targetHeader?: string;
  source: string;
  targetType: string;
  scale?: number | null;
  startRow?: number;
  required?: boolean;
};
export type TransformDraftCheck = {
  name?: string;
  status?: string;
  sourceSum?: string;
  targetSum?: string;
  delta?: string;
  scaleFactor?: string;
  kind?: 'rows' | 'sum' | 'source_summary';
  expectedRows?: number | null;
  actualRows?: number;
};
export type TransformPreview = { sheet?: string; columns?: string[]; rows?: string[][]; totalOutputRows?: number };
export type TransformDraft = {
  draftId: string;
  status: 'pending' | 'executed' | 'superseded' | 'failed';
  outputFilename: string;
  summary?: string;
  templateName?: string;
  sources?: TransformDraftSource[];
  mappings?: TransformDraftMapping[];
  formulaColumns?: string[];
  operations?: string[];
  preview?: TransformPreview & { regions?: TransformPreview[] };
  warnings?: { code?: string; message: string }[];
  preflightChecks?: TransformDraftCheck[];
};
export type EmailAttachmentSourceMeta = {
  mailboxId?: string;
  mailboxLabel?: string;
  mailboxEmail?: string;
  folder?: string;
  emailUid?: number;
  emailSubject?: string;
  emailFrom?: string;
  emailDate?: string;
};
export type EmailDraftAttachment = { id: string; name: string; size: number; sourceKind?: string };
export type EmailDraftMailboxOption = { id: string; label: string; email: string };
export type EmailComposeDraft = {
  mode: 'compose' | 'reply' | 'forward';
  mailboxId: string;
  mailboxLabel?: string;
  fromEmail?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  sourceSubject?: string;
  sourceFrom?: string;
  attachments?: EmailDraftAttachment[];
  availableAttachments?: EmailDraftAttachment[];
  availableMailboxes?: EmailDraftMailboxOption[];
  maxAttachmentMB?: number;
};
export type EmailOrganizeItem = { uid: number; subject: string; from: string; date: string; seen?: boolean };
export type EmailOrganizeDraft = {
  action: 'mark_read' | 'mark_unread' | 'archive' | 'delete';
  mailboxId: string;
  mailboxLabel?: string;
  mailboxEmail?: string;
  folder: string;
  targetFolder?: string;
  permanent?: boolean;
  items: EmailOrganizeItem[];
  selectedUids?: number[];
};
export type EmailActionDraft = {
  draftId: string;
  conversationId?: string;
  kind: 'compose' | 'organize';
  status: 'pending' | 'executing' | 'executed' | 'cancelled' | 'superseded' | 'failed' | 'expired';
  mailboxId?: string;
  draft: EmailComposeDraft | EmailOrganizeDraft;
  final?: EmailComposeDraft | EmailOrganizeDraft;
  result?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  executedAt?: string;
};
export type EmailAttachmentFile = {
  id: string;
  name: string;
  size: number;
  contentType?: string;
  previewable?: boolean;
  sourceKind?: string;
  sourceMeta?: EmailAttachmentSourceMeta;
};
export type TransformConfirm = { draftId: string };
export type SkillRun = Pick<Skill, "id" | "version" | "name"> & { status: string; activation: string; draft?: SkillDraft; draftSaved?: boolean; transformDraft?: TransformDraft; emailDraft?: EmailActionDraft; savedAttachments?: EmailAttachmentFile[]; citationUrls?: string[]; coverage?: { sourcesRead?: number; sourcesPlanned?: number; segmentsRead?: number; segmentsPlanned?: number; webSourcesUsed?: number; totalMatch?: number; readCount?: number; batchesCompleted?: number; totalBatches?: number } };
export type ExportFormat = 'markdown' | 'docx' | 'pdf' | 'xlsx';
export const exportLabels: Record<ExportFormat, string> = { markdown: 'Markdown', docx: 'Word', pdf: 'PDF', xlsx: 'Excel' };
export type ExportRequest = { format: ExportFormat; sourceMessageId?: string };
type ExportResult = { format: ExportFormat; status: 'completed' | 'failed' | 'needs_input'; error?: TurnError };
type Artifact = { id: string; name: string; format: ExportFormat; contentType: string; size: number };
type Attachment = { id: string; name: string; previewable?: boolean; sourceKind?: string; sourceMeta?: EmailAttachmentSourceMeta };
export type ClarificationQuestion = {
  id: string;
  prompt: string;
  required: boolean;
  options?: { id: string; label: string }[];
  recommended?: string;
  recommendationReason?: string;
};
export type Clarification = { rootTurnId: string; round: number; questions: ClarificationQuestion[]; deferred?: boolean };
export type ClarificationAnswer = { questionId: string; optionId?: string; text?: string; skipped?: boolean };
export type ClarificationReply = { turnId: string; answers?: ClarificationAnswer[] };
type AgentInstruction = { id: string; content: string; at: string };
export type Message = { id: string; turnId: string; role: 'user' | 'assistant'; projectSources?: ProjectSource[]; billingId?: string; agentTurnBilling?: boolean; answerCallId?: string; answerReplaced?: boolean; content: string; modelId?: string; status?: Status; error?: TurnError; web?: WebActivity; attachments?: Attachment[]; emailAttachments?: EmailAttachmentFile[]; artifacts?: Artifact[]; export?: ExportResult; steps?: readonly TurnStep[]; contextBudget?: ContextBudget; queuedAt?: string; skill?: SkillRun; scheduledRunId?: string; sourceConversationId?: string; clarification?: Clarification; clarificationReplyTo?: string; followUpQuestions?: string[]; agentInstructions?: AgentInstruction[] };
type WindowMessage = Message & { snapshotEventId?: string };
type Detail = { conversation: Summary; messages: WindowMessage[]; lastEventId: string; scheduledExecution?: boolean;
  agentInputTurnId?: string; hasOlder?: boolean; hasNewer?: boolean; oldestPosition?: number; newestPosition?: number; latestModelId?: string;
  newerEventId?: string };
type List = { conversations: Summary[]; projects?: CloudProject[]; lastEventId: string; scheduledTasksEnabled?: boolean; hasScheduledTasks?: boolean; exportFormats?: ExportFormat[] };
type TurnEvent = { conversationId: string; turnId: string; assistantMessageId: string };
type Event =
  | { type: 'conversation.created'; data: { conversation: Summary } }
  | { type: 'conversation.task_result_added'; data: { conversationId: string; updatedAt: string; assistantMessageId?: string } }
  | { type: 'conversation.result_read'; data: { conversationId: string; messageId: string } }
  | { type: 'conversation.updated'; data: { conversation: Summary } }
  | { type: 'turn.queued'; data: TurnEvent & { userMessageId: string; content: string; modelId: string; updatedAt: string; attachments?: Attachment[]; scheduledRunId?: string; clarificationReplyTo?: string } }
  | { type: 'message.attachment_removed'; data: { conversationId: string; attachmentId: string } }
  | { type: 'turn.started'; data: TurnEvent }
  | { type: 'turn.agent.inputs'; data: TurnEvent & { accepting: boolean } }
  | { type: 'turn.agent.instruction'; data: TurnEvent & { instruction: AgentInstruction } }
  | { type: 'turn.skill'; data: TurnEvent & { skill: SkillRun } }
  | { type: 'turn.context'; data: TurnEvent & { contextBudget: ContextBudget; projectSources?: ProjectSource[] } }
  | { type: 'turn.step'; data: TurnEvent & { step: TurnStep } }
  | { type: 'message.delta'; data: TurnEvent & { text: string; answerCallId?: string } }
  | { type: 'message.answer_replaced'; data: TurnEvent & { content: string; answerCallId: string; replacedCallId: string } }
  | { type: 'message.follow_up_questions'; data: TurnEvent & { followUpQuestions: string[] } }
  | { type: 'message.web'; data: TurnEvent & { web: WebActivity } }
  | { type: 'email.draft.updated'; data: { conversationId: string; turnId: string; draft: EmailActionDraft } }
  | { type: 'turn.completed'; data: TurnEvent & { answerCallId?: string; clarification?: Clarification; updatedAt: string; content?: string; skill?: SkillRun; artifacts?: Artifact[]; export?: ExportResult; steps?: TurnStep[]; executedDraftId?: string; supersededDraftId?: string } }
  | { type: 'turn.failed'; data: TurnEvent & { answerCallId?: string; updatedAt: string; content?: string; skill?: SkillRun; export?: ExportResult; steps?: TurnStep[]; error?: TurnError; resultUnread?: boolean; failedDraftId?: string } };

function sortHistory(list: Summary[]) {
  return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

function updateList(list: Summary[], event: Event) {
  if ('conversation' in event.data) {
    const { conversation } = event.data;
    const previous = list.find(({ id }) => id === conversation.id);
    return sortHistory([{ ...previous, ...conversation }, ...list.filter(({ id }) => id !== conversation.id)]);
  }
  if (event.type !== 'turn.started' && event.type !== 'conversation.result_read' && !('updatedAt' in event.data)) return list;
  const { conversationId } = event.data;
  const next = list.map((item): Summary => {
    if (item.id !== conversationId) return item;
    switch (event.type) {
      case 'turn.queued': return { ...item, activeStatus: 'queued', updatedAt: event.data.updatedAt };
      case 'turn.started': return { ...item, activeStatus: 'generating' };
      case 'turn.completed': return { ...item, activeStatus: undefined, updatedAt: event.data.updatedAt,
        unreadResult: { messageId: event.data.assistantMessageId, status: 'completed' } };
      case 'turn.failed': {
        const resultUnread = event.data.resultUnread ?? (event.data.error?.code !== 'TURN_CANCELLED');
        return { ...item, activeStatus: undefined, updatedAt: event.data.updatedAt,
          unreadResult: resultUnread ? { messageId: event.data.assistantMessageId, status: 'failed' } : item.unreadResult };
      }
      case 'conversation.task_result_added': return { ...item, updatedAt: event.data.updatedAt, unreadResult: event.data.assistantMessageId
        ? { messageId: event.data.assistantMessageId, status: 'completed' } : item.unreadResult };
      case 'conversation.result_read': return item.unreadResult?.messageId === event.data.messageId ? { ...item, unreadResult: undefined } : item;
      default: return item;
    }
  });
  return 'updatedAt' in event.data ? sortHistory(next) : next;
}

function updateDetail(detail: Detail | null, id: string, event: Event): Detail | null {
  if (!detail || BigInt(id) <= BigInt(detail.lastEventId)) return detail;
  if (event.type === 'conversation.created' || event.type === 'conversation.updated') {
    const { conversation } = event.data;
    return conversation.id === detail.conversation.id ? { ...detail, conversation, lastEventId: id } : detail;
  }
  const { data } = event;
  if (data.conversationId !== detail.conversation.id) return detail;
  const inSnapshot = (message: WindowMessage) => !!message.snapshotEventId && BigInt(id) <= BigInt(message.snapshotEventId);
  if (event.type === 'turn.agent.inputs') {
    return { ...detail, lastEventId: id, agentInputTurnId: event.data.accepting ? event.data.turnId
      : detail.agentInputTurnId === event.data.turnId ? undefined : detail.agentInputTurnId };
  }
  if (event.type === 'turn.agent.instruction') {
    return { ...detail, lastEventId: id, messages: detail.messages.map((message) =>
      !inSnapshot(message) && message.id === event.data.assistantMessageId &&
        !message.agentInstructions?.some(({ id }) => id === event.data.instruction.id)
        ? { ...message, agentInstructions: [...(message.agentInstructions ?? []), event.data.instruction] }
        : message) };
  }
  if (event.type === 'email.draft.updated') {
    const nextDraft = event.data.draft;
    return {
      ...detail,
      lastEventId: id,
      messages: detail.messages.map((message) => {
        if (inSnapshot(message) || message.role !== 'assistant' || message.skill?.emailDraft?.draftId !== nextDraft.draftId) return message;
        return { ...message, skill: { ...message.skill, emailDraft: nextDraft } };
      }),
    };
  }
  if (event.type === 'message.attachment_removed') {
    return { ...detail, lastEventId: id, messages: detail.messages.map((message) => inSnapshot(message) ? message : ({
      ...message, attachments: message.attachments?.filter(({ id }) => id !== event.data.attachmentId),
      artifacts: message.artifacts?.filter(({ id }) => id !== event.data.attachmentId),
    })) };
  }
  if (event.type === 'conversation.task_result_added' || event.type === 'conversation.result_read') return detail;
  if (event.type === 'message.follow_up_questions') {
    return { ...detail, lastEventId: id, messages: detail.messages.map((message) =>
      !inSnapshot(message) && message.role === 'assistant' && message.status === 'completed' &&
        message.id === event.data.assistantMessageId && message.turnId === event.data.turnId
        ? { ...message, followUpQuestions: event.data.followUpQuestions }
        : message) };
  }
  if (event.type === 'turn.queued') {
    const { userMessageId, assistantMessageId, turnId, content, modelId, scheduledRunId } = event.data;
    const next = { ...detail, lastEventId: id, latestModelId: modelId, conversation: { ...detail.conversation, updatedAt: event.data.updatedAt } };
    if (detail.hasNewer) return { ...next, newerEventId: id };
    const messages: Message[] = [
      { id: userMessageId, turnId, role: 'user', content, attachments: event.data.attachments, clarificationReplyTo: event.data.clarificationReplyTo },
      { id: assistantMessageId, turnId, role: 'assistant', content: '', modelId, status: 'queued', queuedAt: event.data.updatedAt, scheduledRunId },
    ];
    return { ...next, messages: [...detail.messages, ...messages.filter(({ id }) => !detail.messages.some((message) => message.id === id))] };
  }
  const conversation = 'updatedAt' in data ? { ...detail.conversation, updatedAt: data.updatedAt } : detail.conversation;
  const executedDraftId = event.type === 'turn.completed' ? event.data.executedDraftId : undefined;
  const supersededDraftId = event.type === 'turn.completed' ? event.data.supersededDraftId : undefined;
  const failedDraftId = event.type === 'turn.failed' ? event.data.failedDraftId : undefined;
  const agentInputTurnId = (event.type === 'turn.completed' || event.type === 'turn.failed') && detail.agentInputTurnId === event.data.turnId
    ? undefined : detail.agentInputTurnId;
  return { ...detail, lastEventId: id, conversation, agentInputTurnId, messages: detail.messages.map((message) => {
    if (inSnapshot(message)) return message;
    if (message.id !== event.data.assistantMessageId) {
      const td = message.skill?.transformDraft;
      if (td && executedDraftId && td.draftId === executedDraftId) {
        return { ...message, skill: { ...message.skill!, transformDraft: { ...td, status: 'executed' } } };
      }
      if (td && supersededDraftId && td.draftId === supersededDraftId) {
        return { ...message, skill: { ...message.skill!, transformDraft: { ...td, status: 'superseded' } } };
      }
      if (td && failedDraftId === td.draftId) {
        return { ...message, skill: { ...message.skill!, transformDraft: { ...td, status: 'failed' } } };
      }
      return message;
    }
    if (event.type === 'message.answer_replaced') return {
      ...message, content: event.data.content, answerCallId: event.data.answerCallId, answerReplaced: true, billingId: undefined,
    };
    if (event.type === 'message.delta') {
      const { answerCallId, text } = event.data;
      if (message.answerCallId && answerCallId !== message.answerCallId) return message;
      return { ...message, answerCallId, content: message.content + text };
    }
    if (event.type === 'turn.skill') return { ...message, skill: event.data.skill };
    if (event.type === 'turn.context') return { ...message, contextBudget: event.data.contextBudget, projectSources: event.data.projectSources ?? message.projectSources };
    if (event.type === 'turn.step') {
      const { step } = event.data;
      const steps = message.steps ?? [];
      return { ...message, steps: steps.some(({ id }) => id === step.id)
        ? steps.map((item) => item.id === step.id ? step : item) : [...steps, step] };
    }
    if (event.type === 'message.web') return { ...message, web: event.data.web };
    const status = { 'turn.started': 'generating', 'turn.completed': 'completed', 'turn.failed': 'failed' } as const;
    return { ...message, status: status[event.type], answerCallId: 'answerCallId' in event.data ? event.data.answerCallId : message.answerCallId, content: 'content' in event.data ? event.data.content ?? message.content : message.content,
      clarification: 'clarification' in event.data ? event.data.clarification : message.clarification,
      artifacts: 'artifacts' in event.data ? event.data.artifacts : message.artifacts,
      export: 'export' in event.data ? event.data.export : message.export,
      skill: 'skill' in event.data ? event.data.skill ?? message.skill : message.skill, steps: 'steps' in event.data ? event.data.steps : message.steps, error: event.type === 'turn.failed' ? event.data.error : undefined };
  }) };
}

const knownEvents = new Set(['conversation.created', 'conversation.updated', 'conversation.task_result_added', 'conversation.result_read', 'turn.queued', 'turn.started', 'turn.step', 'turn.skill', 'turn.context', 'turn.agent.inputs', 'turn.agent.instruction', 'message.delta', 'message.answer_replaced', 'message.web', 'message.follow_up_questions', 'message.attachment_removed', 'email.draft.updated', 'turn.completed', 'turn.failed']);

export function useConversations(api: Api, request: Request, selected: string, targetMessage = '') {
  const [exportFormats, setExportFormats] = useState<ExportFormat[]>([]);
  const [scheduledTasksEnabled, setScheduledTasksEnabled] = useState(false);
  const [hasScheduledTasks, setHasScheduledTasks] = useState(false);
  const [list, setList] = useState<Summary[]>([]);
  const [projects, setProjects] = useState<CloudProject[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [connection, setConnection] = useState('正在同步…');
  const [error, setError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [detailNotice, setDetailNotice] = useState('');
  const [windowLoading, setWindowLoading] = useState<'' | 'older' | 'newer'>('');
  const [windowError, setWindowError] = useState('');
  const [windowErrorAction, setWindowErrorAction] = useState<'older' | 'newer' | ''>('');
  const windowRequest = useRef<{ controller: AbortController; events: { id: string; event: Event }[] } | null>(null);
  const windowInFlight = useRef<'' | 'older' | 'newer'>('');
  const [syncRevision, setSyncRevision] = useState(0);
  const [agentRevision, setAgentRevision] = useState(0);
  const [fileRevision, setFileRevision] = useState(0);
  const resync = () => setSyncRevision((revision) => revision + 1);
  useEffect(() => {
    const refresh = () => setSyncRevision((revision) => revision + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const options = { signal };
    let cursor: string | undefined;
    let cursorExpired = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    windowRequest.current?.controller.abort();
    windowRequest.current = null;
    windowInFlight.current = '';
    setDetail((current) => current?.conversation.id === selected ? current : null);
    setError('');
    setDetailError('');
    setDetailNotice('');
    setWindowLoading('');
    setWindowError('');
    setWindowErrorAction('');

    async function connect() {
      setConnection('正在同步…');
      try {
        if (cursor === undefined) {
          const snapshot = await api<List>('/v1/conversations', options);
          let current: Detail | null = null;
          if (selected) {
            try {
              const query = targetMessage
                ? `?limit=40&around=${encodeURIComponent(targetMessage)}`
                : '?limit=40';
              current = await api<Detail>(`/v1/conversations/${selected}${query}`, options);
            } catch (failure) {
              if (targetMessage && failure instanceof ApiError && failure.code === 'MESSAGE_NOT_FOUND') {
                current = await api<Detail>(`/v1/conversations/${selected}?limit=40`, options);
                signal.throwIfAborted();
                setDetailNotice('未找到要定位的消息，已显示会话的最新消息。');
              } else {
                throw failure;
              }
            }
          }
          signal.throwIfAborted();
          setList(snapshot.conversations);
          setProjects(snapshot.projects ?? []);
          setScheduledTasksEnabled(snapshot.scheduledTasksEnabled === true);
          setHasScheduledTasks(snapshot.hasScheduledTasks === true);
          setExportFormats(snapshot.exportFormats ?? []);
          setDetail(current);
          setDetailError('');
          cursor = snapshot.lastEventId;
          if (selected) setAgentRevision((revision) => revision + 1);
          if (cursorExpired) {
            cursorExpired = false;
            if (selected) setFileRevision((revision) => revision + 1);
            window.dispatchEvent(new Event('billing.resync'));
          }
        }
        const response = await requireOk(await request(`/v1/events?after=${cursor}`, options));
        signal.throwIfAborted();
        if (!response.body) throw new Error('无法读取同步事件');
        setConnection('实时同步');
        setError('');
        for await (const frame of readEvents(response.body)) {
          if (signal.aborted) return;
          if (frame.event === 'error') {
            const { code, message } = JSON.parse(frame.data);
            throw new ApiError(code === 'CURSOR_EXPIRED' ? 410 : 0, code, message);
          }
          if (!frame.id || BigInt(frame.id) <= BigInt(cursor)) continue;
          const eventId = frame.id;
          if ((frame.event === 'turn.agent' || frame.event === 'turn.agent.confirmation') && (JSON.parse(frame.data) as TurnEvent).conversationId === selected) {
            setAgentRevision((revision) => revision + 1);
          }
          if (frame.event === 'conversation.files.changed' && (JSON.parse(frame.data) as TurnEvent).conversationId === selected) {
            setFileRevision((revision) => revision + 1);
            setAgentRevision((revision) => revision + 1);
          }
          if (frame.event === 'billing.updated') {
            const update = JSON.parse(frame.data) as { id: string; turnId?: string; answerCallId?: string; agentTurn?: boolean; agentReport?: boolean };
            window.dispatchEvent(new CustomEvent('billing.updated', { detail: update }));
            if (update.turnId) setDetail((current) => current && ({ ...current, messages: current.messages.map((message) =>
              message.role === 'assistant' && message.turnId === update.turnId ? {
                ...message,
                agentTurnBilling: message.agentTurnBilling || update.agentTurn,
                billingId: !update.agentReport && (!message.answerCallId || update.answerCallId === message.answerCallId)
                  ? update.id : message.billingId,
              } : message) }));
          }
          if (frame.event === 'project.updated') {
            setSyncRevision((revision) => revision + 1);
            return;
          }
          if (knownEvents.has(frame.event)) {
            const event = { type: frame.event, data: JSON.parse(frame.data) } as Event;
            setList((current) => updateList(current, event));
            if ('conversationId' in event.data && event.data.conversationId === selected && event.type !== 'turn.queued') {
              windowRequest.current?.events.push({ id: eventId, event });
            }
            if (event.type === 'conversation.task_result_added' && event.data.conversationId === selected) {
              const { assistantMessageId, updatedAt } = event.data;
              let delivered: Message | undefined;
              if (assistantMessageId) {
                const snapshot = await api<Detail>(`/v1/conversations/${selected}?limit=1&around=${encodeURIComponent(assistantMessageId)}`, options);
                signal.throwIfAborted();
                delivered = snapshot.messages[0];
              }
              setDetail((current) => {
                if (!current || BigInt(eventId) <= BigInt(current.lastEventId)) return current;
                const next = { ...current, lastEventId: eventId, conversation: { ...current.conversation, updatedAt } };
                if (current.hasNewer) return { ...next, newerEventId: eventId };
                if (!delivered || current.messages.some(({ id }) => id === delivered.id)) return next;
                return { ...next, messages: [...current.messages, delivered] };
              });
            }
            if (event.type === 'turn.completed' && event.data.conversationId === selected && event.data.skill?.savedAttachments?.length) {
              setFileRevision((revision) => revision + 1);
            }
            setDetail((current) => updateDetail(current, eventId, event));
          }
          cursor = frame.id;
        }
      } catch (failure) {
        if (signal.aborted) return;
        if (selected && cursor === undefined) setDetailError('无法加载对话，请重试。');
        if (failure instanceof ApiError && failure.status === 410) {
          cursor = undefined;
          cursorExpired = true;
        } else if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) {
          setError(failure.message);
          setConnection('同步已停止');
          return;
        }
      }
      if (!signal.aborted) {
        setConnection('正在重连…');
        retry = setTimeout(() => void connect(), 700);
      }
    }

    void connect();
    return () => {
      controller.abort();
      clearTimeout(retry);
      windowRequest.current?.controller.abort();
    };
  }, [api, request, selected, targetMessage, syncRevision]);

  async function loadMessageWindow(direction: 'older' | 'newer') {
    if (!selected || !detail || windowInFlight.current) return false;
    const boundary = direction === 'older' ? detail.oldestPosition : detail.newestPosition;
    if (boundary === undefined) return false;
    const controller = new AbortController();
    const pending = { controller, events: [] as { id: string; event: Event }[] };
    windowRequest.current = pending;
    windowInFlight.current = direction;
    setWindowLoading(direction);
    setWindowError('');
    setWindowErrorAction('');
    try {
      const query = direction === 'older' ? `?limit=40&before=${boundary}` : `?limit=40&after=${boundary}`;
      const page = await api<Detail>(`/v1/conversations/${selected}${query}`, { signal: controller.signal });
      if (controller.signal.aborted || windowRequest.current !== pending) return false;
      // Changes after the page snapshot may have reached the stream while the request was in flight.
      const refreshed = pending.events.reduce((snapshot, { id, event }) => updateDetail(snapshot, id, event) ?? snapshot, page);
      setDetail((current) => {
        if (!current || current.conversation.id !== selected) return current;
        const existing = new Set(current.messages.map(({ id }) => id));
        const incoming = refreshed.messages.filter(({ id }) => !existing.has(id))
          .map((message) => ({ ...message, snapshotEventId: page.lastEventId }));
        return {
          ...current,
          messages: direction === 'older' ? [...incoming, ...current.messages] : [...current.messages, ...incoming],
          hasOlder: direction === 'older' ? page.hasOlder === true : current.hasOlder,
          hasNewer: direction === 'newer'
            ? page.hasNewer === true || BigInt(current.newerEventId ?? 0) > BigInt(page.lastEventId)
            : current.hasNewer,
          oldestPosition: direction === 'older' && page.oldestPosition !== undefined ? page.oldestPosition : current.oldestPosition,
          newestPosition: direction === 'newer' && page.newestPosition !== undefined ? page.newestPosition : current.newestPosition,
        };
      });
      return true;
    } catch (failure) {
      if (!controller.signal.aborted && windowRequest.current === pending) {
        setWindowError('无法加载消息，请重试。');
        setWindowErrorAction(direction);
      }
      return false;
    } finally {
      if (windowRequest.current === pending) {
        windowRequest.current = null;
        windowInFlight.current = '';
        setWindowLoading('');
      }
    }
  }

  function retryWindow() {
    if (windowErrorAction) void loadMessageWindow(windowErrorAction);
  }

  function applyEmailDraftUpdate(nextDraft: EmailActionDraft) {
    setDetail((current) => {
      if (!current) return current;
      return {
        ...current,
        messages: current.messages.map((message) => {
          if (message.role !== 'assistant' || message.skill?.emailDraft?.draftId !== nextDraft.draftId) return message;
          return { ...message, skill: { ...message.skill, emailDraft: nextDraft } };
        }),
      };
    });
  }

  return {
    list, projects, projectRevision: syncRevision, scheduledTasksEnabled, hasScheduledTasks, exportFormats, detail: detail?.conversation.id === selected ? detail : null,
    detailError, detailNotice, connection, error, resync, agentRevision, fileRevision, applyEmailDraftUpdate,
    windowLoading, windowError, loadOlder: () => loadMessageWindow('older'), loadNewer: () => loadMessageWindow('newer'), retryWindow,
  };
}
