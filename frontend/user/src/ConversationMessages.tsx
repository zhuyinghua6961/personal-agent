import type { RefObject } from 'react';
import { Paperclip } from 'lucide-react';
import type { Message } from './conversations';
import { AnswerMarkdown } from './AnswerMarkdown';
import { builtinFailure, TurnProcess } from './TurnProcess';

const webAction = { search: '网页搜索', read_link: '读取链接', open_page: '打开搜索结果', find_in_page: '在网页中查找' } as Record<string, string>;

export function ConversationMessages({ selected, messages, highlighted, canRetry, retryTurn, scrollRegion: messageList, following }: {
  selected: string;
  messages?: Message[];
  highlighted: string;
  canRetry: boolean;
  retryTurn: (id: string) => Promise<void>;
  scrollRegion: RefObject<HTMLDivElement | null>;
  following: RefObject<boolean>;
}) {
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
          return <article aria-label={role === 'assistant' ? '助手回答' : '用户提问'} key={id} id={'message-' + id} tabIndex={-1} className={role} data-highlighted={highlighted === id}>
            {role === 'assistant' && <div className="answer-meta">
              <header className="answer-heading"><span className="workspace-mark" aria-hidden="true" /><span>助手</span></header>
              <TurnProcess message={message} />
            </div>}
            {role === 'user' && !!attachments?.length && <ul className="message-attachments" aria-label="本轮附件">
              {attachments.map(({ id: fileId, name, previewable }) => <li key={fileId}>
                <a href={previewable ? `/?conversation=${selected}&attachment=${fileId}` : `/v1/conversations/${selected}/files/${fileId}`} target="_blank" rel="noopener noreferrer">
                  <Paperclip size={15} aria-hidden="true" />{name}
                </a>
              </li>)}
            </ul>}
            {content && (role === 'assistant' ? <AnswerMarkdown content={content} /> : <p>{content}</p>)}
            {web && (web.errorCode || web.calls.length > 0 || web.sources.length > 0) && <div className="web-activity">
              {web.errorCode && <p className="message-status">{builtinFailure(web.errorCode)}</p>}
              {web.calls.length > 0 && <ul aria-label="联网工具">{web.calls.map(({ id, action, status: state, errorCode }) =>
                <li key={id}>{webAction[action] ?? action} · {state === 'completed' ? '已完成' :
                  state === 'failed' || status === 'failed' ? '失败' : '进行中'}
                  {state === 'failed' && errorCode && ' · ' + builtinFailure(errorCode)}</li>)}</ul>}
              {web.sources.length > 0 && <ol aria-label="来源">{web.sources.map(({ url, title, citations }) =>
                /^https?:\/\//i.test(url) && <li key={url}><a href={url} target="_blank" rel="noopener noreferrer">{title}</a>
                  {citations?.length ? <small className="muted"> · 引用</small> : null}</li>)}</ol>}
            </div>}
            {error && <p className="message-status" data-status="failed">{error.message}</p>}
            {status === 'failed' && <button type="button" disabled={!canRetry}
              title="使用输入框当前选定的模型和设置" onClick={() => void retryTurn(message.turnId)}>重试本轮</button>}
        </article>; })}
      </div>
    </div>
  );
}
