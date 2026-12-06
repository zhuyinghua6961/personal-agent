import { useState, type RefObject } from 'react';
import { Paperclip } from 'lucide-react';
import type { Api, Message, WebSource } from './conversations';
import { WebSnapshotPreview } from './WebSnapshotPreview';
import { AnswerMarkdown } from './AnswerMarkdown';
import { TurnProcess } from './TurnProcess';

export function ConversationMessages({ api, selected, messages, highlighted, canRetry, retryTurn, scrollRegion: messageList, following }: {
  api: Api;
  selected: string;
  messages?: Message[];
  highlighted: string;
  canRetry: boolean;
  retryTurn: (id: string) => Promise<void>;
  scrollRegion: RefObject<HTMLDivElement | null>;
  following: RefObject<boolean>;
}) {
  const [preview, setPreview] = useState<{ selected: string; conversation: string; turn: string; source: WebSource; trigger: HTMLButtonElement }>();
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
            {error && <p className="message-status" data-status="failed">{error.message}</p>}
            {status === 'failed' && !message.scheduledRunId && <button type="button" disabled={!canRetry}
              title="使用输入框当前选定的模型和设置" onClick={() => void retryTurn(message.turnId)}>重试本轮</button>}
        </article>; })}
      </div>
      {preview?.selected === selected && <WebSnapshotPreview api={api} {...preview} onClose={() => setPreview(undefined)} />}
    </div>
  );
}
