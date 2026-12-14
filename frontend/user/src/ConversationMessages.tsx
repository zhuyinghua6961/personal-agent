import { useEffect, useRef, useState, type RefObject } from 'react';
import { Download, Paperclip, Sparkles } from 'lucide-react';
import { exportLabels, type Api, type ExportFormat, type Message, type SkillDraft, type WebSource } from './conversations';
import { WebSnapshotPreview } from './WebSnapshotPreview';
import { AnswerBill } from './BillingUsage';
import { AnswerMarkdown } from './AnswerMarkdown';
import { TurnProcess } from './TurnProcess';
import { TransformDraftCard } from './TransformDraftCard';
import { FileTypeIcon, filePresentation, fileSizeLabel } from './FileTypeIcon';

export function ConversationMessages({ api, selected, messages, highlighted, canRetry, retryTurn, scrollRegion: messageList, following, onSkillSaved, exportFormats, exportReply, onConfirmTransform, unreadMessageId, canRead }: {
  api: Api;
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
  unreadMessageId?: string;
  canRead: boolean;
}) {
  const [preview, setPreview] = useState<{ selected: string; conversation: string; turn: string; source: WebSource; trigger: HTMLButtonElement }>();
  const resultEnd = useRef<HTMLDivElement>(null);
  const renderedResult = messages?.find(({ id, status }) => id === unreadMessageId && (status === 'completed' || status === 'failed'))?.id;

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

  return (
    <div className="message-scroll" ref={messageList} onScroll={(event) => {
      const region = event.currentTarget;
      following.current = region.scrollHeight - region.clientHeight - region.scrollTop < 48;
    }}>
      {!selected && <div className="chat-welcome">
        <span className="workspace-mark" aria-hidden="true" />
        <h2>今天想聊些什么？</h2>
      </div>}
      <div className="messages" aria-label="对话消息" role="log" aria-live="off">
        {messages?.map((message) => {
          const { id, role, status, content, error, web, attachments } = message;
          const openSource = (source: WebSource, trigger: HTMLButtonElement) => setPreview({ selected, conversation: message.sourceConversationId ?? selected, turn: message.turnId, source, trigger });
          return <article aria-label={role === 'assistant' ? '助手回答' : '用户提问'} key={id} id={'message-' + id} tabIndex={-1} className={role} data-highlighted={highlighted === id}>
            {role === 'assistant' && <div className="answer-meta">
              <header className="answer-heading"><span className="workspace-mark" aria-hidden="true" /><span>{message.scheduledRunId ? '定时任务报告' : '助手'}</span></header>
              <TurnProcess message={message} openSource={openSource} />
            </div>}
            {role === 'user' && !!attachments?.length && <ul className="message-attachments" aria-label="本轮附件">
              {attachments.map(({ id: fileId, name, previewable }) => <li key={fileId}>
                <a href={previewable ? `/?conversation=${selected}&attachment=${fileId}` : `/v1/conversations/${selected}/files/${fileId}`} target="_blank" rel="noopener noreferrer">
                  <Paperclip size={15} aria-hidden="true" />{name}
                </a>
              </li>)}
            </ul>}
            {content && (role === 'assistant' ? <AnswerMarkdown content={content} webSources={web?.sources} openSource={openSource}
              citationUrls={message.skill?.citationUrls} /> : <p>{content}</p>)}
            {role === 'assistant' && message.skill?.draft && <SkillDraftCard api={api} turnId={message.turnId}
              draft={message.skill.draft} alreadySaved={message.skill.draftSaved === true} onSaved={onSkillSaved} />}
            {role === 'assistant' && message.skill?.transformDraft && <TransformDraftCard
              draft={message.skill.transformDraft} canConfirm={canRetry} onConfirm={onConfirmTransform} />}
            {!!message.artifacts?.length && <ul className="message-attachments message-artifacts" aria-label="生成的文件">
              {message.artifacts.map((file) => {
                const type = filePresentation(file.name, file.format);
                return <li key={file.id}>
                  <a href={`/v1/conversations/${selected}/files/${file.id}`} download={file.name} aria-label={`下载 ${file.name}`}>
                    <FileTypeIcon type={type} />
                    <span className="artifact-details">
                      <strong>{file.name}</strong>
                      <small><span>{type.label}</span><span>{fileSizeLabel(file.size)}</span></small>
                    </span>
                    <Download className="artifact-download" size={17} aria-hidden="true" />
                  </a>
                </li>;
              })}
            </ul>}
            {role === 'assistant' && status === 'completed' && message.export?.status === 'failed' &&
              <p className="message-status" data-status="failed">{message.export.error?.message}</p>}
            {role === 'assistant' && status === 'completed' && content && !message.clarification && !message.scheduledRunId &&
              (message.export?.status === 'failed' && exportFormats.includes(message.export.format)
                ? <div className="answer-export"><button type="button" disabled={!canRetry} onClick={() => void exportReply(id, message.export!.format)}>重试导出</button></div>
                : content !== '文件已生成。' && !message.skill?.draft && !message.skill?.transformDraft && message.skill?.status !== 'needs_input' && exportFormats.some((format) => format !== 'xlsx') && <div className="answer-export">
                    <select aria-label="导出此回复" disabled={!canRetry} value="" onChange={(event) => void exportReply(id, event.target.value as ExportFormat)}>
                    <option value="" disabled>导出此回复</option>
                    {exportFormats.filter((format) => format !== 'xlsx').map((format) => <option key={format} value={format}>{exportLabels[format]}</option>)}
                    </select>
                  </div>)}
            {role === 'assistant' && message.billingId && <AnswerBill api={api} id={message.billingId} />}
            {error && <p className="message-status" data-status="failed">{error.message}</p>}
            {status === 'failed' && !message.scheduledRunId && !messages.some((item) => item.turnId === message.turnId && item.clarificationReplyTo) && <button type="button" disabled={!canRetry}
              title="使用输入框当前选定的模型和设置" onClick={() => void retryTurn(message.turnId)}>重试本轮</button>}
            {id === renderedResult && <div ref={resultEnd} className="message-result-end" aria-hidden="true" />}
        </article>; })}
      </div>
      {preview?.selected === selected && <WebSnapshotPreview api={api} {...preview} onClose={() => setPreview(undefined)} />}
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
      await onSaved().catch(() => undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败，请重试。');
      setState('idle');
    }
  }
  return <section className="skill-draft" aria-label="技能草稿">
    <h3><Sparkles size={17} aria-hidden="true" /> {draft.name}</h3>
    <p>{draft.description}</p>
    <p className="muted">{draft.inputHint}</p>
    <details><summary>查看执行说明</summary><p>{draft.instructions}</p></details>
    {error && <p role="alert" className="error">{error}</p>}
    {saved ? <span role="status" className="skill-notice">已保存</span> :
      <button type="button" className="primary" disabled={state === 'saving'} onClick={() => void save()}>
        {state === 'saving' ? '正在保存…' : '保存技能'}
      </button>}
  </section>;
}
