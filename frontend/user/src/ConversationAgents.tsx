import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Bot } from 'lucide-react';
import { AnswerMarkdown } from './AnswerMarkdown';
import type { Api } from './conversations';

type Agent = { sessionId: string; name: string; taskId: string; turnId: string; status: string; version: number };
type Activity = {
  id: string; kind: string; at: string; taskId: string; version: number;
  status: string; goal?: string; report?: unknown; errorCode?: string;
};
type AgentPage = { items: Agent[]; active: Agent[]; nextCursor: string | null };
type ActivityPage = { items: Activity[]; session: Agent; nextCursor: string | null };

const statuses: Record<string, string> = {
  queued: '排队中', running: '进行中', waiting_confirmation: '等待确认', stopping: '正在停止',
  completed: '已完成', failed: '失败', interrupted: '已中断',
};
const actions: Record<string, string> = {
  create: '收到任务', wake: '唤醒后收到任务', update: '收到新版本', started: '开始执行',
  completed: '提交报告', hint: '收到补充提示', retry: '排队重试', interrupt: '收到中断指令',
  failed: '执行失败', interrupted: '已中断', queued: '重新排队', superseded: '任务已替换',
  'attempt.interrupted': '本次尝试已中断', 'attempt.superseded': '旧版本尝试已结束',
};

function usePage<T>(api: Api, path: string, revision: number) {
  const [state, setState] = useState<{ path: string; data?: T; error?: boolean }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const { signal } = controller;
    api<T>(path, { signal }).then((data) => {
      if (!signal.aborted) setState({ path, data });
    }).catch(() => {
      if (!signal.aborted) setState((previous) => ({ path, data: previous?.path === path ? previous.data : undefined, error: true }));
    });
    return () => controller.abort();
  }, [api, path, revision, retry]);
  const current = state?.path === path ? state : undefined;
  return { data: current?.data, error: current?.error, retry: () => setRetry((value) => value + 1) };
}

export function useConversationAgents(api: Api, conversationId: string, revision: number) {
  const root = conversationId ? '/v1/conversations/' + conversationId + '/agents' : '';
  return usePage<AgentPage>(api, root, revision);
}

type AgentList = ReturnType<typeof useConversationAgents>;

function AgentState({ status }: { status: string }) {
  return <span className="agent-state muted" role="status">{statuses[status] ?? '状态更新'}</span>;
}

export function ConversationAgents({ conversationId, api, live, revision, visible }: {
  conversationId: string; api: Api; live: AgentList; revision: number; visible: boolean;
}) {
  const [opened, setOpened] = useState<Agent>();
  const [before, setBefore] = useState('');
  const [historyBefore, setHistoryBefore] = useState('');
  const back = useRef<HTMLButtonElement>(null);
  const root = '/v1/conversations/' + conversationId + '/agents';
  const history = usePage<AgentPage>(api, visible && !opened && before ? root + '?before=' + before : '', 0);
  const detail = usePage<ActivityPage>(api, visible && opened ? root + '/' + opened.sessionId + (historyBefore ? '?before=' + historyBefore : '') : '', revision);
  const page = before ? history : live;
  const active = live.data?.active ?? [];
  const agents = [...active, ...(page.data?.items ?? []).filter((item) => !active.some(({ sessionId }) => sessionId === item.sessionId))];

  if (opened) {
    const current = detail.data?.session ?? agents.find(({ sessionId }) => sessionId === opened.sessionId) ?? opened;
    return <>
      <div className="agent-thread-header">
        <button type="button" className="icon-button" aria-label="返回子 Agent 列表" ref={back} onClick={() => {
          setOpened(undefined);
          setHistoryBefore('');
          requestAnimationFrame(() => (document.getElementById('agent-thread-' + opened.sessionId) ??
            document.getElementById('sidebar-tab-agents'))?.focus());
        }}><ArrowLeft size={16} aria-hidden="true" /></button>
        <h3>{current.name}</h3><AgentState status={current.status} />
      </div>
      {historyBefore && <button type="button" onClick={() => setHistoryBefore('')}>返回最新活动</button>}
      {detail.error && <p role="alert" className="error">无法加载子线程。 <button type="button" onClick={detail.retry}>重试</button></p>}
      {!detail.data && !detail.error && <p className="muted" role="status">正在加载子线程…</p>}
      {detail.data && <>
        {detail.data.nextCursor && <button type="button" onClick={() => setHistoryBefore(detail.data?.nextCursor ?? '')}>查看更早活动</button>}
        <ol className="agent-activity turn-timeline">
          {[...detail.data.items].reverse().map((item) => <li className="turn-stage" key={item.id}>
            <span className="turn-stage-icon"><Bot size={15} aria-hidden="true" /></span>
            <div className="turn-stage-content">
              <div className="turn-stage-line"><strong>{actions[item.kind] ?? '任务进度'}</strong>
                <time dateTime={item.at}>{new Date(item.at).toLocaleString('zh-CN')}</time>
              </div>
              {item.version > 1 && <span className="muted">任务版本 {item.version}</span>}
              {item.goal && <p>{item.goal}</p>}
              {item.report != null && (typeof item.report === 'string'
                ? <AnswerMarkdown content={item.report} externalOnly />
                : <pre>{JSON.stringify(item.report, null, 2)}</pre>)}
              {item.errorCode && <p className="muted">{item.errorCode}</p>}
            </div>
          </li>)}
        </ol>
      </>}
    </>;
  }

  return <>
    {page.error && <p className="error" role="alert">无法加载子 Agent。 <button type="button" onClick={page.retry}>重试</button></p>}
    {!page.data && !page.error && <p className="muted" role="status">正在加载子 Agent…</p>}
    {!!page.data && !agents.length && <p className="sidebar-empty muted">此对话暂无子 Agent。</p>}
    <ul className="question-list agent-list">
      {agents.map((agent) => <li key={agent.sessionId}>
        <button type="button" id={'agent-thread-' + agent.sessionId} onClick={() => {
          setOpened(agent);
          requestAnimationFrame(() => back.current?.focus());
        }}>
          <Bot size={16} aria-hidden="true" /><span>{agent.name}</span><AgentState status={agent.status} />
        </button>
      </li>)}
    </ul>
    {before && <button type="button" onClick={() => setBefore('')}>返回第一页</button>}
    {page.data?.nextCursor && <button type="button" onClick={() => setBefore(page.data?.nextCursor ?? '')}>更多子 Agent</button>}
  </>;
}
