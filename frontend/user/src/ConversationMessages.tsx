import type { ProjectSource } from './CloudProjects';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ArrowDown, CalendarClock, Check, ChevronDown, Copy, Download, FileSpreadsheet, Globe, LoaderCircle, Mail, RotateCw, Save, Sparkles } from 'lucide-react';
import { exportLabels, type Api, type EmailActionDraft, type ExportFormat, type Message, type SkillDraft, type WebSource } from './conversations';
import { WebSnapshotPreview } from './WebSnapshotPreview';
import { AnswerBill } from './BillingUsage';
import { AnswerMarkdown } from './AnswerMarkdown';
import { skillCommand } from './skillCommand';
import { TurnProcess } from './TurnProcess';
import { TransformDraftCard } from './TransformDraftCard';
import { EmailActionDraftCard } from './EmailActionDraftCard';
import { FileTypeIcon, filePresentation, fileSizeLabel } from './FileTypeIcon';
import { BrandMark } from './Brand';
import { readerFormat, type OpenFileReader } from './fileReaderTypes';
import { showToast } from '../../toast';

const starterPrompts = [
  { icon: FileSpreadsheet, title: '整理与核对表格', description: '上传 Excel 或 CSV，梳理异常并输出标准文件', text: '帮我分析上传表格中的关键指标，并指出可能存在的异常或重复项。' },
  { icon: Globe, title: '联网深度调研', description: '检索公开资料并附带可核验网页快照引用', text: '请帮我联网调研最新动态，整理成结构化要点并附上来源链接。' },
  { icon: Sparkles, title: '调用或创建技能', description: '复用已有工作流，或把常用步骤沉淀成技能', text: skillCommand + ' ' },
  { icon: CalendarClock, title: '规划定期报告', description: '按日历或固定周期自动执行并生成汇报', text: '帮我规划一个每日早报任务，聚焦我关注的技术和行业进展。' },
] as const;

export function ConversationMessages({ api, selected, messages, highlighted, canRetry, retryTurn, scrollRegion: messageList, following, onSkillSaved, exportFormats, exportReply, onConfirmTransform, onEmailDraftUpdated, openMCP, retryMCP, openAgent, unreadMessageId, canRead, onSelectStarter, followUp, openFileReader, activeFileId,
  hasOlder, hasNewer, loadingOlder, loadingNewer, windowError, retryWindow, loadOlder, loadNewer, saveProjectMemory, openProjectSource }: {
  api: Api;
  openFileReader: OpenFileReader;
  activeFileId?: string;
  selected: string;
  messages?: Message[];
  highlighted: string;
  canRetry: boolean;
  retryTurn: (id: string) => Promise<void>;
  scrollRegion: RefObject<HTMLDivElement | null>;
  following: RefObject<boolean>;
  onSkillSaved: () => Promise<void>;
  exportFormats: ExportFormat[];
  exportReply: (id: string, format: ExportFormat) => Promise<void>;
  onConfirmTransform: (draftId: string) => Promise<string | undefined>;
  onEmailDraftUpdated?: (draft: EmailActionDraft) => void;
  openMCP?: (connectionId?: string) => void;
  retryMCP?: (turnId: string) => void;
  openAgent?: (sessionId: string, trigger: HTMLButtonElement) => void;
  unreadMessageId?: string;
  canRead: boolean;
  onSelectStarter?: (text: string) => void;
  followUp?: { messageId: string; available: boolean; send: (text: string, group: HTMLElement) => void };
  hasOlder?: boolean;
  hasNewer?: boolean;
  loadingOlder: boolean;
  loadingNewer: boolean;
  windowError: string;
  retryWindow: () => void;
  loadOlder: () => Promise<boolean>;
  loadNewer: () => Promise<boolean>;
  saveProjectMemory?: (message: Message) => void;
  openProjectSource?: (source: ProjectSource) => void;
}) {
  const [preview, setPreview] = useState<{ selected: string; conversation: string; turn: string; source: WebSource; trigger: HTMLButtonElement }>();
  const [copiedId, setCopiedId] = useState('');
  const copiedTimer = useRef<number>(0);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const resultEnd = useRef<HTMLDivElement>(null);
  const pendingOlder = useRef<{ height: number; top: number; firstId?: string } | undefined>(undefined);
  const renderedResult = messages?.find(({ id, status }) => id === unreadMessageId && (status === 'completed' || status === 'failed'))?.id;

  useEffect(() => {
    setShowScrollBottom(false);
  }, [selected]);

  useLayoutEffect(() => {
    const pending = pendingOlder.current;
    if (!pending) return;
    const firstId = messages?.[0]?.id;
    if (firstId !== pending.firstId) {
      const region = messageList.current;
      if (region) region.scrollTop = pending.top + (region.scrollHeight - pending.height);
      pendingOlder.current = undefined;
    } else if (!loadingOlder) {
      pendingOlder.current = undefined;
    }
  }, [messages, loadingOlder, messageList]);

  useEffect(() => {
    const marker = resultEnd.current;
    const root = messageList.current;
    if (!canRead || !renderedResult || !marker || !root || preview?.selected === selected) return;
    const controller = new AbortController();
    let inView = false;
    let requested = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    function markRead() {
      if (requested || !inView || document.visibilityState !== 'visible') return;
      requested = true;
      void api(`/v1/conversations/${selected}/results/${renderedResult}/read`, { method: 'POST', signal: controller.signal })
        .catch(() => {
          if (controller.signal.aborted) return;
          retry = setTimeout(() => { requested = false; markRead(); }, 2000);
        });
    }

    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.intersectionRatio > 0;
      markRead();
    }, { root });
    observer.observe(marker);
    document.addEventListener('visibilitychange', markRead);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', markRead);
      controller.abort();
      clearTimeout(retry);
    };
  }, [api, canRead, messageList, preview?.selected, renderedResult, selected]);

  async function copyAnswer(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      showToast('回复已复制到剪贴板');
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopiedId(''), 1800);
    } catch {
      showToast('复制失败，请手动选中文本复制', 'error');
    }
  }

  async function older() {
    const region = messageList.current;
    if (region) pendingOlder.current = {
      height: region.scrollHeight, top: region.scrollTop, firstId: messages?.[0]?.id,
    };
    const loaded = await loadOlder();
    if (!loaded) pendingOlder.current = undefined;
  }

  return (
    <div className="message-scroll-shell">
      <div className="message-scroll" ref={messageList} onScroll={(event) => {
        const region = event.currentTarget;
        const distance = region.scrollHeight - region.clientHeight - region.scrollTop;
        following.current = distance < 48;
        setShowScrollBottom(distance > 160);
      }}>
        {!selected && <div className="chat-welcome">
          <BrandMark />
          <h2>今天想聊些什么？</h2>
          {onSelectStarter && <div className="starter-grid">
            {starterPrompts.map(({ icon: Icon, title, description, text }) => <button key={title} type="button" className="starter-card"
              onClick={() => onSelectStarter(text)}>
              <span className="starter-icon" aria-hidden="true"><Icon size={17} /></span>
              <span className="starter-text"><strong>{title}</strong><small>{description}</small></span>
            </button>)}
          </div>}
        </div>}
        <div className="messages" aria-label="对话消息" role="log" aria-live="off">
          {selected && (hasOlder || loadingOlder) && <div className="message-window-control message-window-older">
            {loadingOlder
              ? <span role="status"><LoaderCircle size={14} aria-hidden="true" /> 正在加载更早消息…</span>
              : <button type="button" onClick={() => void older()}>加载更早消息</button>}
          </div>}
          {windowError && <div className="message-window-control message-window-error" role="alert">
            <span>{windowError}</span><button type="button" onClick={retryWindow}>重试</button>
          </div>}
          {messages?.map((message) => {
            const { id, role, status, content, error, web, attachments } = message;
            const openSource = (source: WebSource, trigger: HTMLButtonElement) => setPreview({ selected, conversation: message.sourceConversationId ?? selected, turn: message.turnId, source, trigger });
            const canExport = role === 'assistant' && status === 'completed' && !!content && !message.clarification && !message.scheduledRunId;
            const showRetryExport = canExport && message.export?.status === 'failed' && exportFormats.includes(message.export.format);
            const showExportSelect = canExport && !showRetryExport && content !== '文件已生成。' && !message.skill?.draft && !message.skill?.transformDraft && !message.skill?.emailDraft && message.skill?.status !== 'needs_input' && exportFormats.some((format) => format !== 'xlsx');
            const showRetryTurn = status === 'failed' && !message.scheduledRunId && !messages.some((item) => item.turnId === message.turnId && item.clarificationReplyTo);
            const showCopy = role === 'assistant' && status === 'completed' && !!content.trim();
            const turnBilling = role === 'assistant' && message.agentTurnBilling && !message.sourceConversationId;
            const showBill = role === 'assistant' && (turnBilling || !!message.billingId);
            const hasActions = showCopy || showRetryExport || showExportSelect || showBill || showRetryTurn;

            return <article aria-label={role === 'assistant' ? '助手回答' : '用户提问'} key={id} id={'message-' + id} tabIndex={-1} className={role} data-highlighted={highlighted === id}>
              {!!message.agentInstructions?.length && <ol className="turn-instructions" aria-label="本轮补充指令">
                {message.agentInstructions.map(({ id, content }) => <li key={id}>{content}</li>)}
              </ol>}
              {role === 'assistant' && <div className="answer-meta">
                <header className="answer-heading"><BrandMark /><span>{message.scheduledRunId ? '定时任务报告' : '助手'}</span></header>
                <TurnProcess message={message} openSource={openSource} openMCP={openMCP} retryMCP={canRetry ? () => retryMCP?.(message.turnId) : undefined} openAgent={openAgent} />
              </div>}
              {role === 'user' && !!attachments?.length && <ul className="message-attachments" aria-label="本轮附件">
                {attachments.map(({ id: fileId, name, previewable }) => {
                  const type = filePresentation(name);
                  return <li key={fileId}>
                    {readerFormat({ id: fileId, name }) ?
                      <div className="reader-upload-chip">
                        <button type="button" className="reader-file-button" aria-expanded={activeFileId === fileId}
                          onClick={(event) => openFileReader({ id: fileId, name }, event.currentTarget)}>
                          <FileTypeIcon type={type} /><span>{name}</span>
                        </button>
                        <a href={`/v1/conversations/${selected}/files/${fileId}`} download={name}
                          aria-label={`下载 ${name}`} title="下载原件"><Download size={14} aria-hidden="true" /></a>
                      </div> : <a href={previewable ? `/?conversation=${selected}&attachment=${fileId}` : `/v1/conversations/${selected}/files/${fileId}`}
                        target="_blank" rel="noopener noreferrer"><FileTypeIcon type={type} /><span>{name}</span></a>}
                  </li>;
                })}
              </ul>}
              {message.answerReplaced && status === 'generating' && <p className="message-status" role="status">正在重新生成回答，已替换上一版草稿。</p>}
              {content && (role === 'assistant' ? <AnswerMarkdown content={content} highlightCode={status !== 'queued' && status !== 'generating'} webSources={web?.sources} openSource={openSource}
                citationUrls={message.skill?.citationUrls} /> : <p>{content}</p>)}
              {!!message.projectSources?.length && <details className="cloud-project-sources">
                <summary>本轮项目参考</summary>
                <ul>{message.projectSources.map((source, index) => <li key={source.memoryId ?? source.messageId}>
                  <button type="button" onClick={() => openProjectSource?.(source)}>
                    {source.memoryId ? '已保存记忆' : '历史消息'} {index + 1}
                  </button>
                </li>)}</ul>
              </details>}
              {saveProjectMemory && content.trim() && !message.scheduledRunId && (role === 'user' || status === 'completed') &&
                <button type="button" className="cloud-memory-save" onClick={() => saveProjectMemory(message)}>保存为项目记忆</button>}
              {role === 'assistant' && message.skill?.draft && <SkillDraftCard api={api} turnId={message.turnId}
                draft={message.skill.draft} alreadySaved={message.skill.draftSaved === true} onSaved={onSkillSaved} />}
              {role === 'assistant' && message.skill?.transformDraft && <TransformDraftCard
                draft={message.skill.transformDraft} canConfirm={canRetry} onConfirm={onConfirmTransform} />}
              {role === 'assistant' && message.skill?.emailDraft && <EmailActionDraftCard
                api={api} conversationId={message.sourceConversationId ?? selected}
                draft={message.skill.emailDraft} onUpdated={(next) => onEmailDraftUpdated?.(next)} />}
              {role === 'assistant' && !!(message.emailAttachments?.length || message.skill?.savedAttachments?.length) && <ul className="message-attachments message-artifacts" aria-label="已转存的邮件附件">
                {(message.emailAttachments?.length ? message.emailAttachments : message.skill!.savedAttachments!).map((file) => {
                  const type = filePresentation(file.name);
                  const targetConv = message.sourceConversationId ?? selected;
                  const href = `/v1/conversations/${targetConv}/files/${file.id}`;
                  const originHint = file.sourceMeta?.emailSubject
                    ? `来自邮件「${file.sourceMeta.emailSubject}」`
                    : '来自邮件附件';
                  const details = <><FileTypeIcon type={type} />
                    <span className="artifact-details">
                      <strong>{file.name}</strong>
                      <small>
                        <span className="email-attachment-badge"><Mail size={11} aria-hidden="true" /> 邮件附件</span>
                        <span>{fileSizeLabel(file.size)}</span>
                        <span>{originHint}</span>
                      </small>
                    </span></>;
                  return <li key={file.id}>
                    {readerFormat(file) ? <div className="reader-file-card">
                      <button type="button" className="reader-file-button" aria-expanded={activeFileId === file.id}
                        onClick={(event) => openFileReader({ ...file, conversationId: targetConv }, event.currentTarget)}>{details}</button>
                      <a className="icon-button" href={href} download={file.name} aria-label={`下载 ${file.name}`}
                        title="下载原件"><Download size={16} aria-hidden="true" /></a>
                    </div> : <a href={href} download={file.name} aria-label={`下载 ${file.name}`}>
                      {details}<Download className="artifact-download" size={16} aria-hidden="true" />
                    </a>}
                  </li>;
                })}
              </ul>}
              {!!message.artifacts?.length && <ul className="message-attachments message-artifacts" aria-label="生成的文件">
                {message.artifacts.map((file) => {
                  const type = filePresentation(file.name, file.format);
                  const details = <><FileTypeIcon type={type} />
                    <span className="artifact-details">
                      <strong>{file.name}</strong>
                      <small><span>{type.label}</span><span>{fileSizeLabel(file.size)}</span></small>
                    </span></>;
                  const href = `/v1/conversations/${selected}/files/${file.id}`;
                  return <li key={file.id}>
                    {readerFormat(file) ? <div className="reader-file-card">
                      <button type="button" className="reader-file-button" aria-expanded={activeFileId === file.id}
                        onClick={(event) => openFileReader(file, event.currentTarget)}>{details}</button>
                      <a className="icon-button" href={href} download={file.name} aria-label={`下载 ${file.name}`}
                        title="下载原件"><Download size={16} aria-hidden="true" /></a>
                    </div> : <a href={href} download={file.name} aria-label={`下载 ${file.name}`}>
                      {details}<Download className="artifact-download" size={16} aria-hidden="true" />
                    </a>}
                  </li>;
                })}
              </ul>}
              {role === 'assistant' && status === 'completed' && message.export?.status === 'failed' &&
                <p className="message-status" data-status="failed">{message.export.error?.message}</p>}
              {error && <p className="message-status" data-status="failed">{error.message}</p>}
              {hasActions && <div className="answer-actions" data-always-visible={showRetryTurn || showRetryExport || undefined}>
                {showCopy && <button type="button" className="icon-button" aria-label="复制回复" title="复制回复"
                  onClick={() => void copyAnswer(id, content)}>
                  {copiedId === id ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                </button>}
                {showRetryExport && <div className="answer-export"><button type="button" disabled={!canRetry} onClick={() => void exportReply(id, message.export!.format)}>
                  <RotateCw size={14} aria-hidden="true" /> 重试导出
                </button></div>}
                {showExportSelect && <div className="answer-export">
                  <span className="select-pill answer-export-pill">
                    <Download size={13} className="select-pill-icon" aria-hidden="true" />
                    <select aria-label="导出此回复" disabled={!canRetry} value="" onChange={(event) => void exportReply(id, event.target.value as ExportFormat)}>
                      <option value="" disabled>导出此回复</option>
                      {exportFormats.filter((format) => format !== 'xlsx').map((format) => <option key={format} value={format}>{exportLabels[format]}</option>)}
                    </select>
                    <ChevronDown size={12} className="select-pill-chevron" aria-hidden="true" />
                  </span>
                </div>}
                {showBill && <AnswerBill api={api} id={message.billingId}
                  turn={turnBilling ? { conversationId: selected, turnId: message.turnId } : undefined} />}
                {showRetryTurn && <button type="button" className="retry-turn" disabled={!canRetry}
                  title="使用输入框当前选定的模型和设置" onClick={() => void retryTurn(message.turnId)}>
                  <RotateCw size={14} aria-hidden="true" /> 重试本轮
                </button>}
              </div>}
              {id === followUp?.messageId && !!message.followUpQuestions?.length &&
                <div className="answer-follow-ups" role="group" aria-label="推荐追问">
                  {message.followUpQuestions.map((question) =>
                    <button type="button" key={question} aria-disabled={!followUp.available}
                      onClick={(event) => {
                        const group = event.currentTarget.parentElement;
                        if (followUp.available && group) followUp.send(question, group);
                      }}>{question}</button>)}
                </div>}
              {id === renderedResult && <div ref={resultEnd} className="message-result-end" aria-hidden="true" />}
            </article>; })}
          {selected && (hasNewer || loadingNewer) && <div className="message-window-control message-window-newer">
            {loadingNewer
              ? <span role="status"><LoaderCircle size={14} aria-hidden="true" /> 正在加载更新的消息…</span>
              : <button type="button" onClick={() => void loadNewer()}>加载更新消息</button>}
          </div>}
        </div>
        {preview?.selected === selected && <WebSnapshotPreview api={api} {...preview} onClose={() => setPreview(undefined)} />}
      </div>
      {selected && showScrollBottom && <button type="button" className="scroll-bottom-button" aria-label="回到底部" title="回到底部"
        onClick={() => {
          following.current = true;
          const region = messageList.current;
          if (!region) return;
          const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
          region.scrollTo({ top: region.scrollHeight, behavior });
        }}><ArrowDown size={16} aria-hidden="true" /></button>}
    </div>
  );
}

function SkillDraftCard({ api, turnId, draft, alreadySaved, onSaved }: {
  api: Api;
  turnId: string;
  draft: SkillDraft;
  alreadySaved: boolean;
  onSaved: () => Promise<void>;
}) {
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState('');
  const saved = state === 'saved' || alreadySaved;
  async function save() {
    setState('saving');
    setError('');
    try {
      await api('/v1/skill-drafts/' + turnId + '/save', { method: 'POST' });
      setState('saved');
      showToast('技能已保存');
      await onSaved().catch(() => undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败，请重试。');
      setState('idle');
    }
  }
  return <section className="skill-draft" aria-label="技能草稿">
    <h3><Sparkles size={16} aria-hidden="true" /> {draft.name}</h3>
    <p>{draft.description}</p>
    <p className="muted">{draft.inputHint}</p>
    <details><summary>查看执行说明</summary><p>{draft.instructions}</p></details>
    {error && <p role="alert" className="error">{error}</p>}
    {saved ? <span role="status" className="skill-notice"><Check size={14} aria-hidden="true" /> 已保存</span> :
      <button type="button" className="primary" disabled={state === 'saving'} onClick={() => void save()}>
        <Save size={15} aria-hidden="true" /> {state === 'saving' ? '正在保存…' : '保存技能'}
      </button>}
  </section>;
}
