import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Bot } from 'lucide-react';
import { duration } from './TurnProcess';
import { AnswerMarkdown } from './AnswerMarkdown';
import type { Api } from './conversations';
import { activeAgentStep, agentActions, agentStatuses, latestAgentProgress, type AgentActivity, type AgentThreadTarget } from '../../agent-activity';

type Agent = { sessionId: string; name: string; taskId: string; turnId: string; status: string; version: number; goal?: string };
type AgentPage = { items: Agent[]; active: Agent[]; nextCursor: string | null };
type ActivityPage = { items: AgentActivity[]; session: Agent; nextCursor: string | null };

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
  return <span className="agent-state muted" role="status">{agentStatuses[status] ?? '状态更新'}</span>;
}

export function ConversationAgents({ conversationId, api, live, revision, visible, target }: {
  conversationId: string; api: Api; live: AgentList; revision: number; visible: boolean; target?: AgentThreadTarget;
}) {
  const [opened, setOpened] = useState(target?.sessionId);
  const [at, setAt] = useState(target?.activityId);
  const focusedActivity = useRef<string>(undefined);
  const [before, setBefore] = useState('');
  const [historyBefore, setHistoryBefore] = useState('');
  const back = useRef<HTMLButtonElement>(null);
  const root = '/v1/conversations/' + conversationId + '/agents';
  const history = usePage<AgentPage>(api, visible && !opened && before ? root + '?before=' + before : '', 0);
  const detail = usePage<ActivityPage>(api, visible && opened ? root + '/' + opened + (historyBefore ? '?before=' + historyBefore : at ? '?at=' + at : '') : '', revision);
  const page = before ? history : live;
  const active = live.data?.active ?? [];
  const agents = [...active, ...(page.data?.items ?? []).filter((item) => !active.some(({ sessionId }) => sessionId === item.sessionId))];

  useEffect(() => {
    if (!target) return;
    setOpened(target.sessionId);
    setAt(target.activityId);
    setHistoryBefore('');
    focusedActivity.current = undefined;
  }, [target]);

  useEffect(() => {
    if (!visible || !at || focusedActivity.current === at || !detail.data?.items.some(({ id }) => id === at)) return;
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById('agent-activity-' + at);
      if (!row) return;
      row.focus();
      row.scrollIntoView({ block: 'nearest' });
      if (document.activeElement === row) focusedActivity.current = at;
    });
    return () => cancelAnimationFrame(frame);
  }, [at, detail.data, target, visible]);

  const activeStep = visible && !historyBefore && !at ? activeAgentStep(detail.data?.items ?? []) : undefined;
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!activeStep) return;
    tick(Date.now());
    const timer = window.setInterval(() => tick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeStep?.id]);

  if (opened) {
    const current = detail.data?.session ?? agents.find(({ sessionId }) => sessionId === opened);
    return <>
      <div className="agent-thread-header">
        <button type="button" className="icon-button" aria-label="返回子 Agent 列表" ref={back} onClick={() => {
          setOpened(undefined);
          setHistoryBefore('');
          setAt(undefined);
          requestAnimationFrame(() => (document.getElementById('agent-thread-' + opened) ??
            document.getElementById('sidebar-tab-agents'))?.focus());
        }}><ArrowLeft size={16} aria-hidden="true" /></button>
        <h3>{current?.name ?? '子 Agent'}</h3>{current && <AgentState status={current.status} />}
      </div>
      {(historyBefore || at) && <button type="button" onClick={() => { setHistoryBefore(''); setAt(undefined); }}>返回最新活动</button>}
      {detail.error && <p role="alert" className="error">无法加载子线程。 <button type="button" onClick={detail.retry}>重试</button></p>}
      {!detail.data && !detail.error && <p className="muted" role="status">正在加载子线程…</p>}
      {detail.data && <>
        {detail.data.nextCursor && <button type="button" onClick={() => setHistoryBefore(detail.data?.nextCursor ?? '')}>查看更早活动</button>}
        <ol className="agent-activity turn-timeline">
          {latestAgentProgress(detail.data.items).reverse().map((item, idx, list) => {
            const prev = idx > 0 ? list[idx - 1] : undefined;
            const duplicateAdoptedReport = item.kind === 'report.adopted' && prev?.kind === 'completed' &&
              prev.attemptId && prev.attemptId === item.attemptId && prev.report != null;
            return <li className="turn-stage" key={item.id} id={'agent-activity-' + item.id} tabIndex={item.id === at ? -1 : undefined}>
            <span className="turn-stage-icon"><Bot size={15} aria-hidden="true" /></span>
            <div className="turn-stage-content">
              <div className="turn-stage-line"><strong>{agentActions[item.kind] ?? '任务进度'}</strong>
                {item.tool && <span className="muted">{item.tool}</span>}
                {item.modelId && <span className="muted">{item.modelId}</span>}
                {item.durationMs != null && <span className="turn-time">{duration(item.durationMs)}</span>}
                {activeStep?.id === item.id && <span className="turn-time">{duration(Math.max(0, now - Date.parse(item.at)))}</span>}
                <time dateTime={item.at}>{new Date(item.at).toLocaleString('zh-CN')}</time>
              </div>
              <span className="muted">版本 {item.version}{item.attemptId && ` · 尝试 ${item.attemptId.slice(0, 8)}`}</span>
              {item.source && <p className="muted">{item.source}</p>}
              {item.goal && <p>{item.goal}</p>}
              {item.summary && <p className="turn-stage-reasoning">{item.summary}</p>}
              {item.report != null && !duplicateAdoptedReport && (typeof item.report === 'string'
                ? <AnswerMarkdown content={item.report} externalOnly />
                : <pre>{JSON.stringify(item.report, null, 2)}</pre>)}
              {!duplicateAdoptedReport && !!item.reportDetails?.sources?.length && <p>来源 {item.reportDetails.sources.map(({ title }) => title).join('、')}</p>}
              {!duplicateAdoptedReport && !!item.reportDetails?.issues?.length && <ul aria-label="验收问题">
                {item.reportDetails.issues.map((issue, index) => <li key={index}>{issue}</li>)}
              </ul>}
              {!duplicateAdoptedReport && !!item.reportDetails?.unresolved?.length && <ul aria-label="未解决项">
                {item.reportDetails.unresolved.map((entry, index) => <li key={index}>{entry}</li>)}
              </ul>}
              {item.artifact && <a href={`/v1/conversations/${conversationId}/files/${item.artifact.id}`} download={item.artifact.name}>
                {item.artifact.name}
              </a>}
              {item.errorCode && <p className="muted">{item.errorCode}</p>}
            </div>
          </li>; })}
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
          setOpened(agent.sessionId);
          setAt(undefined);
          requestAnimationFrame(() => back.current?.focus());
        }}>
          <Bot size={16} aria-hidden="true" />
          <span className="agent-list-meta">
            <span>{agent.name}</span>
            {agent.goal && <small className="muted agent-list-goal">{agent.goal}</small>}
          </span>
          <AgentState status={agent.status} />
        </button>
      </li>)}
    </ul>
    {before && <button type="button" onClick={() => setBefore('')}>返回第一页</button>}
    {page.data?.nextCursor && <button type="button" onClick={() => setBefore(page.data?.nextCursor ?? '')}>更多子 Agent</button>}
  </>;
}
