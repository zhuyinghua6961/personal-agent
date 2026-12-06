import { useEffect, useState } from 'react';
import { ArrowLeft, MessageCircle, RefreshCw } from 'lucide-react';
import type { Api } from './conversations';

const endpoint = '/v1/profile/im/qq/sessions';
type Session = { id: string; kind: 'direct' | 'group'; updatedAt: string | null };
type SessionList = { sessions: Session[]; next: string | null };
type Message = { position: number; speaker: string; text: string; at: string | null };
type History = { allowed: boolean; messages: Message[]; older: number | null };

function title(session: Session) {
  return (session.kind === 'group' ? 'QQ 群聊 ' : 'QQ 单聊 ') + session.id.slice(0, 8);
}

function localTime(at: string) {
  return new Date(at).toLocaleString();
}

export function QQSessions({ api }: { api: Api }) {
  const [list, setList] = useState<SessionList>();
  const [selected, setSelected] = useState<Session>();
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [listCursor, setListCursor] = useState<string>();
  const [messageCursor, setMessageCursor] = useState<number>();
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const query = selected
      ? '/' + selected.id + (messageCursor ? '?before=' + messageCursor : '')
      : (listCursor ? '?after=' + encodeURIComponent(listCursor) : '');
    const options = { signal: controller.signal };
    const request = selected
      ? api<History>(endpoint + query, options).then((value) => {
        if (!controller.signal.aborted) setHistory(value);
      })
      : api<SessionList>(endpoint + query, options).then((value) => {
        if (!controller.signal.aborted) setList(value);
      });
    void request.catch((failure) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取 QQ 会话。');
    }).finally(() => {
      if (!controller.signal.aborted) setBusy(false);
    });
    return () => controller.abort();
  }, [api, selected, revision, listCursor, messageCursor]);

  function load(change: () => void) {
    setBusy(true);
    setError('');
    setHistory(undefined);
    change();
    setRevision((value) => value + 1);
  }

  return <section className="qq-sessions" aria-label="QQ 会话">
    <div className="qq-sessions-heading">
      {selected && <button type="button" onClick={() => load(() => {
        setSelected(undefined);
        setMessageCursor(undefined);
      })}><ArrowLeft size={16} aria-hidden="true" /> 返回列表</button>}
      {selected && <h2>{title(selected)}</h2>}
      <button type="button" disabled={busy} onClick={() => load(() => setMessageCursor(undefined))}>
        <RefreshCw size={16} aria-hidden="true" /> 刷新
      </button>
    </div>
    {busy && <p className="muted" role="status">正在读取 QQ 会话…</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {!busy && !error && (selected ? history && (
      history.allowed ? <>
        <p className="muted">显示服务保留的最近 7 天消息。</p>
        {history.older && <button type="button" onClick={() => load(() => setMessageCursor(history.older ?? undefined))}>查看更早消息</button>}
        {messageCursor && <button type="button" onClick={() => load(() => setMessageCursor(undefined))}>返回最新消息</button>}
        {history.messages.length === 0 ? <p>暂无保留的消息。</p> : <ol className="qq-transcript">
          {[...history.messages].reverse().map((message) => <li key={message.position}>
            <div><strong>{message.speaker}</strong>{message.at && <time dateTime={message.at}>{localTime(message.at)}</time>}</div>
            <p>{message.text}</p>
          </li>)}
        </ol>}
      </> : <p>{selected.kind === 'group' ? '群内已授权机器人处理消息的成员需同意网页查看。请在原群 @ 机器人并发送 /网页授权。' : '请在 QQ 单聊中发送 /网页授权，按提示同意后刷新。'}</p>
    ) : list && <>
      {list.sessions.length === 0 ? <p>暂无 QQ 会话。绑定机器人并在 QQ 中完成会话授权后，即可在这里查看。</p> :
        <ul className="qq-session-list">{list.sessions.map((session) => <li key={session.id}>
          <button type="button" onClick={() => load(() => setSelected(session))}>
            <MessageCircle size={17} aria-hidden="true" />
            <span>{title(session)}{session.updatedAt && <small>最近消息 {localTime(session.updatedAt)}</small>}</span>
          </button>
        </li>)}</ul>}
      {listCursor && <button type="button" onClick={() => load(() => setListCursor(undefined))}>返回第一页</button>}
      {list.next && <button type="button" onClick={() => load(() => setListCursor(list.next ?? undefined))}>下一页</button>}
    </>)}
  </section>;
}
