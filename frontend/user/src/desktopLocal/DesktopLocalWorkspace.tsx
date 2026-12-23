import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { Cloud, FolderOpen, Laptop, PanelLeft, Plus, SquarePen } from 'lucide-react';
import { AnswerMarkdown } from '../AnswerMarkdown';
import { readSkillCommand } from '../skillCommand';
import { ConfirmDialog } from '../ConfirmDialog';
import { keepDrawerFocus } from '../drawerFocus';
import { SidebarResize, useSidebarWidths } from '../SidebarResize';
import { LocalMCPConfirmations } from './LocalMCPConfirmations';
import { LocalTurnProcess } from './LocalTurnProcess';
import { LocalTurnArtifacts, LocalTurnFiles } from './LocalTurnFiles';
import { LocalEditorDialog } from './LocalEditorDialog';
import { LocalProjectSidebar, type LocalEditor, type OpenEditor } from './LocalProjectSidebar';
import type { DesktopLocalBridge, LocalAction, LocalExecution, LocalModelCatalog, LocalModelProgress, LocalResult, LocalTurn, LocalView, WorkspaceStatus } from './contract';
import './local.css';

declare global {
  interface Window {
    personalAgentLocal?: DesktopLocalBridge;
  }
}

const narrowWindow = window.matchMedia('(max-width: 920px)');
const pathStatusText: Record<WorkspaceStatus | 'checking', string> = {
  unbound: '未绑定工作区',
  ready: '工作区',
  missing: '目录不存在或已移动',
  'not-directory': '该路径已不是一个目录',
  'permission-denied': '系统拒绝访问该目录',
  unavailable: '当前无法访问该目录',
  checking: '正在检查工作区…',
};

type Confirmation = {
  action: LocalAction;
  title: string;
  message: string;
  label: string;
  trigger: HTMLElement;
};

export default function DesktopLocalWorkspace() {
  const bridge = window.personalAgentLocal;
  const [view, setView] = useState<LocalView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [editor, setEditor] = useState<LocalEditor>();
  const [confirm, setConfirm] = useState<Confirmation>();
  const editorTrigger = useRef<HTMLButtonElement>(null);
  const operationPending = useRef(false);
  const project = view?.projects.find(({ id }) => id === view.projectId);
  const session = project?.sessions.find(({ id }) => id === view?.sessionId);
  const { executions, refresh: refreshExecutions, error: executionError } = useExecutions(bridge, session?.id);
  const byTurn = new Map<string, LocalExecution[]>();
  for (const execution of executions) {
    const list = byTurn.get(execution.turnId);
    if (list) list.push(execution);
    else byTurn.set(execution.turnId, [execution]);
  }
  const pendingApprovals = executions.filter(({ state, command }) => state === 'pending' && !command).length;
  const [narrow, setNarrow] = useState(narrowWindow.matches);
  const [sidebarOpen, setSidebarOpen] = useState(!narrowWindow.matches);
  const drawer = narrow && sidebarOpen;
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const sidebarClose = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const messageScroll = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [focusTarget, setFocusTarget] = useState<(() => HTMLElement | null | undefined)>();
  const [pathRevision, setPathRevision] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = session ? drafts[session.id] ?? '' : '';
  const pendingTurn = useRef<{ sessionId: string; content: string; turnId: string; attemptId: string; modelId: string }>(null);
  const [partial, setPartial] = useState<Record<string, LocalModelProgress>>({});
  const [modelId, setModelId] = useState(() => localStorage.getItem('desktop-local-model') ?? '');
  const [skillId, setSkillId] = useState('');
  const [mcpMode, setMCPMode] = useState<'auto' | 'manual' | 'off'>('auto');
  const [mcpConnectionIds, setMCPConnectionIds] = useState<string[]>([]);
  const [thinkingMode, setThinkingMode] = useState('default');
  const [thinkingEffort, setThinkingEffort] = useState('');
  const [catalog, setCatalog] = useState<LocalModelCatalog>();
  const [catalogError, setCatalogError] = useState('');
  const [catalogRevision, refreshCatalog] = useState(0);
  const active = view?.turns.some(({ modelRun }) => modelRun?.status === 'running');
  const currentModel = catalog?.models.find(({ id }) => id === modelId) ?? catalog?.models[0];
  const chosenModel = currentModel?.id ?? '';
  const mode = currentModel?.thinking?.modes?.includes(thinkingMode) ? thinkingMode : 'default';
  const efforts = (currentModel?.thinking?.efforts ?? []).filter(value => mode !== 'enabled' || value !== 'none');
  const effort = efforts.includes(thinkingEffort) ? thinkingEffort : '';
  const refreshPending = useRef(false);
  const turnRequest = useRef(0);
  const widths = useSidebarWidths();
  const workspaceStatus = useWorkspaceStatus(bridge, project?.id, project?.workspacePath, pathRevision);
  const failedQuote = view?.turns.filter(({ modelRun }) => modelRun?.code === 'BILLING_PRICE_CHANGED' ||
    modelRun?.code === 'MODEL_NOT_FOUND').at(-1)?.modelRun?.id;
  useEffect(() => {
    if (failedQuote) refreshCatalog(revision => revision + 1);
  }, [failedQuote]);

  const run = useCallback(async (work: () => Promise<LocalResult<LocalView | null>>, modal = false) => {
    if (operationPending.current) return false;
    operationPending.current = true;
    setBusy(true);
    const setFailure = modal ? setDialogError : setError;
    setFailure('');
    try {
      const result = await work();
      if (result.ok) {
        if (result.value) setView(result.value);
        return true;
      }
      setFailure(result.message);
    } catch {
      setFailure('无法连接桌面本地服务，请重试。');
    } finally {
      operationPending.current = false;
      setBusy(false);
    }
    return false;
  }, []);

  const load = useCallback(() => {
    if (bridge) void run(() => bridge.load());
  }, [bridge, run]);

  useEffect(() => {
    if (!bridge || !session?.id) return;
    let stale = false;
    setCatalogError('');
    void bridge.modelCatalog().then((result) => {
      if (stale) return;
      if (result.ok) setCatalog(result.value);
      else {
        setCatalog(undefined);
        setCatalogError(result.message);
      }
    }).catch(() => {
      if (stale) return;
      setCatalog(undefined);
      setCatalogError('无法读取模型目录。');
    });
    return () => { stale = true; };
  }, [bridge, Boolean(session?.id), catalogRevision]);

  const refreshTurns = useCallback(async () => {
    if (!bridge) return;
    if (operationPending.current) {
      refreshPending.current = true;
      return;
    }
    refreshPending.current = false;
    const request = ++turnRequest.current;
    const result = await bridge.load();
    if (request !== turnRequest.current) return;
    if (result.ok && !operationPending.current) {
      setView((current) => current && current.sessionId === result.value.sessionId
        ? { ...current, turns: result.value.turns } : current);
    } else if (operationPending.current) refreshPending.current = true;
  }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    const unsubscribeProgress = bridge.onModelProgress((event) => setPartial(current => ({ ...current, [event.sessionId]: event })));
    const unsubscribeChange = bridge.onModelChange(() => {
      void refreshTurns().catch(() => setError('无法刷新本轮状态。'));
    });
    return () => { unsubscribeProgress(); unsubscribeChange(); };
  }, [bridge, refreshTurns]);

  useEffect(() => {
    if (!busy && refreshPending.current) void refreshTurns().catch(() => setError('无法刷新本轮状态。'));
  }, [busy, refreshTurns]);

  useEffect(load, [load]);
  useEffect(() => {
    const change = () => {
      setNarrow(narrowWindow.matches);
      setSidebarOpen(!narrowWindow.matches);
    };
    narrowWindow.addEventListener('change', change);
    return () => narrowWindow.removeEventListener('change', change);
  }, []);
  useLayoutEffect(() => {
    if (drawer) sidebarClose.current?.focus();
  }, [drawer]);
  useLayoutEffect(() => {
    if (busy || !focusTarget) return;
    focusTarget()?.focus();
    setFocusTarget(undefined);
  }, [busy, focusTarget]);

  function restoreFocus(target: () => HTMLElement | null | undefined) {
    setFocusTarget(() => target);
  }

  const lastTurn = view?.turns.at(-1)?.id;
  useLayoutEffect(() => {
    const scroll = messageScroll.current;
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
    followOutput.current = true;
  }, [session?.id, lastTurn]);
  const currentProgress = session ? partial[session.id] : undefined;
  const partialText = currentProgress?.text;
  useLayoutEffect(() => {
    const scroll = messageScroll.current;
    if (scroll && followOutput.current && !document.activeElement?.closest('.local-turn-process')) {
      scroll.scrollTop = scroll.scrollHeight;
    }
  }, [partialText]);

  function update(action: LocalAction, modal = false) {
    if (!bridge) return Promise.resolve(false);
    return run(() => bridge.update(action), modal);
  }

  function closeSidebar() {
    setSidebarOpen(false);
    restoreFocus(() => sidebarToggle.current);
  }

  function focusSession() {
    if (narrow) setSidebarOpen(false);
    restoreFocus(() => composer.current || main.current);
  }

  async function createSession(projectId: string) {
    if (await update({ type: 'create-session', id: crypto.randomUUID(), projectId, title: '新会话' })) focusSession();
  }

  async function selectSession(id: string) {
    if (await update({ type: 'select-session', id })) focusSession();
  }

  const openEditor: OpenEditor = (target, trigger) => {
    editorTrigger.current = trigger;
    setDialogError('');
    setEditor(target);
  };

  function closeEditor() {
    setEditor(undefined);
    setDialogError('');
    restoreFocus(() => {
      const trigger = editorTrigger.current;
      return trigger?.isConnected ? trigger : document.getElementById('local-new-project');
    });
  }

  function askArchive() {
    if (!editor || editor.type === 'create-project') return;
    const session = editor.type === 'manage-session';
    setDialogError('');
    setConfirm({
      action: { type: session ? 'archive-session' : 'archive-project', id: editor.id },
      title: session ? '归档会话' : '归档项目',
      message: session ? `归档「${editor.title}」并保留消息历史。可从「已归档」恢复。`
        : `归档「${editor.name}」及其会话，保留工作区目录和文件。可从「已归档」恢复。`,
      label: '归档',
      trigger: document.activeElement as HTMLElement,
    });
  }

  function askUnbind(trigger: HTMLButtonElement) {
    if (!project) return;
    setDialogError('');
    setConfirm({
      action: { type: 'unbind-workspace', id: project.id },
      title: '解绑工作区',
      message: '解绑后可重新选择工作区。已有轮次继续保留各自的目录记录。',
      label: '解绑',
      trigger,
    });
  }

  function cancelConfirmation() {
    const trigger = confirm?.trigger;
    setConfirm(undefined);
    setDialogError('');
    restoreFocus(() => trigger);
  }

  async function acceptConfirmation() {
    if (!confirm || !await update(confirm.action, true)) return;
    setConfirm(undefined);
    setDialogError('');
    if (editor) closeEditor();
    else restoreFocus(() => document.getElementById('local-pick-workspace'));
  }

  async function pickWorkspace(trigger: HTMLButtonElement) {
    if (!project || !bridge || operationPending.current) return;
    await run(() => bridge.pickWorkspace(project.id));
    setPathRevision((revision) => revision + 1);
    restoreFocus(() => trigger.isConnected ? trigger : null);
  }

  async function saveTurn(event: FormEvent) {
    event.preventDefault();
    if (!bridge || !session || !draft.trim() || operationPending.current || active) return;
    if (!chosenModel && !catalogError && catalog?.models.length !== 0) return;
    const command = readSkillCommand(draft, catalog?.skills ?? []);
    if (chosenModel && command && (!command.skill || !command.request.trim())) {
      setError('请选择已启用的技能并填写任务。');
      return;
    }
    const content = draft.trim();
    const previous = pendingTurn.current;
    const pending = previous?.sessionId === session.id && previous.content === content && previous.modelId === chosenModel
      ? previous : { sessionId: session.id, content, modelId: chosenModel, turnId: crypto.randomUUID(), attemptId: crypto.randomUUID() };
    pendingTurn.current = pending;
    const ok = chosenModel
      ? await run(() => bridge.startModel({
        id: pending.attemptId, turnId: pending.turnId, sessionId: session.id, content,
        modelId: chosenModel, skillId: command?.skill?.id ?? (skillId || undefined), mcpMode,
        mcpConnectionIds: mcpMode === 'manual' ? mcpConnectionIds : undefined,
        billingQuoteVersion: currentModel?.billingQuote?.version,
        thinkingMode: mode !== 'default' ? mode : undefined, thinkingEffort: effort || undefined,
      }))
      : await update({ type: 'append-turn', id: pending.turnId, sessionId: session.id, content });
    if (ok) {
      pendingTurn.current = null;
      setDrafts((current) => ({ ...current, [session.id]: current[session.id] === draft ? '' : current[session.id] }));
    }
    restoreFocus(() => composer.current);
  }

  async function retryModel(turn: LocalTurn) {
    if (!bridge || !session || !turn.modelRun || active) return;
    const { id: previousId, modelId } = turn.modelRun;
    await run(() => bridge.startModel({ sessionId: session.id, turnId: turn.id, modelId, previousId, id: crypto.randomUUID(),
      billingQuoteVersion: catalog?.models.find(model => model.id === modelId)?.billingQuote?.version }));
    restoreFocus(() => composer.current);
  }

  return <div className="workspace desktop-local" data-history-open={sidebarOpen} style={{ '--left-width': widths.left + 'px' } as CSSProperties}>
    <header className="top" inert={drawer}>
      <button ref={sidebarToggle} className="icon-button history-toggle" type="button" aria-label="项目与会话"
        aria-controls="conversation-history" aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(!sidebarOpen)}>
        <PanelLeft size={18} />
      </button>
      <h1 title={session?.title ?? project?.name}>{session?.title ?? project?.name ?? '本地模式'}</h1>
      <div className="tools">
        <span className="archived-status"><Laptop size={15} aria-hidden="true" />本机运行</span>
        <a className="desktop-local-link" href="/"><Cloud size={16} aria-hidden="true" />云端对话</a>
      </div>
    </header>
    <LocalProjectSidebar view={view} visible={sidebarOpen} drawer={narrow} busy={busy} error={drawer && view ? error : ''} run={update}
      restoreFocus={restoreFocus} edit={openEditor} createSession={(id) => void createSession(id)} selectSession={(id) => void selectSession(id)}
      close={closeSidebar} closeRef={sidebarClose} onKeyDown={(event) => {
        if (event.key === 'Escape' && drawer && !event.defaultPrevented) closeSidebar();
        if (drawer) keepDrawerFocus(event);
      }} />
    {!narrow && sidebarOpen && <SidebarResize side="left" width={widths.left} maximum={widths.limit('left')}
      change={(width) => widths.set('left', width)} />}
    {drawer && <button className="drawer-backdrop" type="button" tabIndex={-1} aria-hidden="true" onClick={closeSidebar} />}
    <main id="workspace-main" ref={main} className="main" tabIndex={-1} inert={drawer}>
      {project && <div className="local-workspace-bar" aria-label="当前项目与工作区">
        <div className="local-workspace-info">
          <p><strong>{project.name}</strong></p>
          {session?.cloudSessionId && <p className="muted local-path">会话 ID {session.cloudSessionId}</p>}
          <p className="local-mode" aria-live="polite">默认权限{session && ` · ${pendingApprovals ? pendingApprovals + ' 项待审批' : '无待审批'}`}</p>
          <p role="status" className={project.workspacePath && workspaceStatus !== 'ready' && workspaceStatus !== 'checking' ? 'local-path-warning' : 'muted'}>
            <FolderOpen size={15} aria-hidden="true" />
            <span>{pathStatusText[workspaceStatus]}</span>
          </p>
          {project.workspacePath && <p className="local-path" title={project.workspacePath}>{project.workspacePath}</p>}
        </div>
        <div className="local-workspace-actions">
          <button id="local-pick-workspace" type="button" disabled={busy} onClick={(event) => void pickWorkspace(event.currentTarget)}>
            {!project.workspacePath ? '绑定目录' : workspaceStatus === 'ready' || workspaceStatus === 'checking' ? '更换目录' : '重新定位'}
          </button>
          {project.workspacePath && <button type="button" disabled={busy} onClick={(event) => askUnbind(event.currentTarget)}>解绑</button>}
        </div>
      </div>}
      {error && (!drawer || !view) && <p className="workspace-error error" role="alert">{error}</p>}
      {executionError && <div className="workspace-error error" role="alert">{executionError}
        <button type="button" onClick={refreshExecutions}>重试读取执行记录</button></div>}
      {!bridge ? <div className="empty-conversation"><p role="alert">无法连接桌面本地服务。请重新启动应用。</p></div>
        : !view ? <div className="empty-conversation">
          {error ? <button type="button" disabled={busy} onClick={load}>重试加载</button> : <p role="status">正在读取本地项目…</p>}
        </div> : !project ? <div className="empty-conversation local-empty">
          <FolderOpen size={26} aria-hidden="true" />
          <h2>{view.projects.some((item) => !item.archived) ? '选择一个项目' : '创建本地项目'}</h2>
          {view.projects.some((item) => !item.archived) && !sidebarOpen &&
            <button type="button" onClick={() => setSidebarOpen(true)}>查看项目</button>}
          <button type="button" className="primary" disabled={busy}
            onClick={(event) => openEditor({ type: 'create-project', id: crypto.randomUUID() }, event.currentTarget)}>
            <Plus size={16} aria-hidden="true" />新建项目
          </button>
        </div> : !session ? <div className="empty-conversation local-empty">
          <SquarePen size={26} aria-hidden="true" />
          <h2>{project.sessions.some((item) => !item.archived) ? '选择或新建会话' : '这个项目还没有活跃会话'}</h2>
          <button className="primary" type="button" disabled={busy} onClick={() => void createSession(project.id)}>新建会话</button>
        </div> : <>
          <div className="message-scroll" ref={messageScroll} aria-label="本地会话历史" tabIndex={0} onScroll={({ currentTarget }) => {
            followOutput.current = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop < 32;
          }}>
            <div className="messages">
              {!view.turns.length && <p className="muted">这个会话还没有消息</p>}
              {view.turns.map((turn) => <section key={turn.id} className="local-turn">
                <details className="local-turn-workspace">
                  <summary>本轮工作区</summary>
                  <p>{turn.workspacePath ?? '未绑定工作区'}</p>
                </details>
                {turn.messages.map((message) => <article key={message.id} className={message.role} aria-label={message.role === 'user' ? '你的消息' : '助手回复'}>
                  {message.role === 'assistant' ? <AnswerMarkdown content={message.content} externalOnly /> : <p>{message.content}</p>}
                </article>)}
                {turn.modelRun?.status === 'running' && <>
                  {currentProgress?.attemptId === turn.modelRun.id && currentProgress.text && <article className="assistant" aria-label="助手正在回复">
                    <p>{currentProgress.text}</p>
                  </article>}
                </>}
                {turn.modelRun?.message && <div className="local-model-result">
                  <p className="muted" role="status">{turn.modelRun.message}</p>
                  {!turn.cancelled && ['failed', 'interrupted'].includes(turn.modelRun.status) &&
                    <button type="button" disabled={busy || active} onClick={() => void retryModel(turn)}>继续本轮</button>}
                </div>}
                {turn.modelRun?.status === 'running' && <LocalMCPConfirmations bridge={bridge} sessionId={session.id} turnId={turn.id} />}
                <LocalTurnArtifacts bridge={bridge} records={byTurn.get(turn.id) ?? []} />
                <LocalTurnProcess bridge={bridge} turn={turn} records={byTurn.get(turn.id) ?? []} />
                <LocalTurnFiles bridge={bridge} sessionId={session.id} turn={turn}
                  executions={byTurn.get(turn.id) ?? []} refresh={refreshExecutions} />
              </section>)}
            </div>
          </div>
          <form className="composer-area" onSubmit={(event) => void saveTurn(event)}>
            <div className="composer">
              <textarea ref={composer} value={draft} maxLength={100000} aria-label="本地会话消息" placeholder="输入消息"
                onChange={(event) => {
                  const content = event.target.value;
                  setDrafts((current) => ({ ...current, [session.id]: content }));
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }} />
              <div className="composer-actions">
                <div className="local-model-options">
                  {catalog?.models.length ? <label>模型 <select aria-label="模型" value={chosenModel} disabled={busy || active}
                    onChange={(event) => {
                      setModelId(event.target.value);
                      localStorage.setItem('desktop-local-model', event.target.value);
                    }}>
                    {catalog.models.map((model) => <option key={model.id} value={model.id}>
                      {model.name} · {model.providerName}{model.billingQuote &&
                        ` · ${model.billingQuote.currency} ${model.billingQuote.input} 输入 / ${model.billingQuote.output} 输出（每百万 token）`}
                    </option>)}
                  </select></label> : <p className="local-composer-status muted" role="status">
                    {catalogError || (catalog ? '账号没有可用模型。' : '正在读取模型目录…')}
                    {(catalogError || catalog) && <> <a href="/">登录或检查账号</a>{' '}
                      <button type="button" onClick={() => refreshCatalog((value) => value + 1)}>刷新模型</button></>}
                  </p>}
                  {Boolean(chosenModel && catalog?.skills.length) && <label>Skill <select aria-label="Skill" value={skillId}
                    disabled={busy || active} onChange={(event) => setSkillId(event.target.value)}>
                    <option value="">自动</option>
                    {catalog?.skills.map((skill) => <option key={skill.id} value={skill.id}>{skill.name}</option>)}
                  </select></label>}
                  {!!currentModel?.thinking?.modes?.length && <label>思考模式 <select value={mode} disabled={busy || active}
                    onChange={event => setThinkingMode(event.target.value)}>
                    <option value="default">默认</option>
                    {currentModel.thinking.modes.filter(value => value !== 'default').map(value =>
                      <option key={value} value={value}>{value === 'enabled' ? '开启' : '关闭'}</option>)}
                  </select></label>}
                  {!!efforts.length && <label>思考强度 <select value={effort} disabled={busy || active}
                    onChange={event => setThinkingEffort(event.target.value)}>
                    <option value="">默认</option>{efforts.map(value => <option key={value} value={value}>{value}</option>)}
                  </select></label>}
                  {Boolean(chosenModel && catalog?.mcp.some(({ enabled }) => enabled)) && <>
                    <label>MCP <select aria-label="MCP" value={mcpMode} disabled={busy || active}
                      onChange={event => setMCPMode(event.target.value as typeof mcpMode)}>
                      <option value="auto">自动匹配</option><option value="manual">手动选择</option><option value="off">本轮关闭</option>
                    </select></label>
                    {mcpMode === 'manual' && catalog?.mcp.filter(item => item.enabled).map(({ id, name }) =>
                      <label key={id}><input type="checkbox" checked={mcpConnectionIds.includes(id)}
                        disabled={busy || active || mcpConnectionIds.length >= 3 && !mcpConnectionIds.includes(id)}
                        onChange={event => setMCPConnectionIds(current => event.target.checked ? [...current, id] : current.filter(value => value !== id))} />
                        {name}</label>)}
                  </>}

                </div>
                <div className="composer-submit-actions">
                  <button type="submit" className="primary" disabled={busy || active || !draft.trim() || !catalog && !catalogError}>{active ? '执行中…' : chosenModel ? '发送' : '保存消息'}</button>
                </div>
              </div>
            </div>
          </form>
        </>}
    </main>
    {editor && <LocalEditorDialog editor={editor} busy={busy} error={confirm ? '' : dialogError} cancel={closeEditor}
      askArchive={askArchive} save={(action) => void update(action, true).then((ok) => { if (ok) closeEditor(); })} />}
    <ConfirmDialog open={!!confirm} title={confirm?.title ?? ''} message={confirm?.message ?? ''} confirmLabel={confirm?.label ?? ''}
      busy={busy} danger error={dialogError} onConfirm={() => void acceptConfirmation()} onCancel={cancelConfirmation} />
  </div>;
}

function useWorkspaceStatus(bridge: DesktopLocalBridge | undefined, projectId: string | undefined, path: string | null | undefined, revision: number): WorkspaceStatus | 'checking' {
  const [status, setStatus] = useState<{ projectId: string; path: string; value: WorkspaceStatus }>();
  useEffect(() => {
    if (!bridge || !projectId || !path) return;
    let stale = false;
    let checking = false;
    const refresh = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const result = await bridge.workspaceStatus(projectId);
        if (!stale) setStatus({ projectId, path, value: result.ok ? result.value : 'unavailable' });
      } catch {
        if (!stale) setStatus({ projectId, path, value: 'unavailable' });
      } finally {
        checking = false;
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 15000);
    window.addEventListener('focus', refresh);
    return () => {
      stale = true;
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [bridge, projectId, path, revision]);
  if (!path) return 'unbound';
  return status && status.projectId === projectId && status.path === path ? status.value : 'checking';
}

function useExecutions(bridge: DesktopLocalBridge | undefined, sessionId: string | undefined) {
  const [data, setData] = useState<{ sessionId: string; executions: LocalExecution[] }>();
  const [failure, setFailure] = useState<{ sessionId: string; message: string }>();
  const refreshRef = useRef<() => void>(null);
  const refresh = useCallback(() => refreshRef.current?.(), []);
  useEffect(() => {
    if (!bridge || !sessionId) return;
    let alive = true;
    let reading = false;
    let dirty = false;
    const read = async () => {
      reading = true;
      dirty = false;
      try {
        const result = await bridge.executions(sessionId);
        if (!alive) return;
        if (result.ok) {
          setData({ sessionId, executions: result.value });
          setFailure(undefined);
        } else setFailure({ sessionId, message: result.message });
      } catch {
        if (alive) setFailure({ sessionId, message: '无法读取本地执行记录。' });
      } finally {
        reading = false;
        if (alive && dirty) void read();
      }
    };
    refreshRef.current = () => {
      if (reading) dirty = true;
      else void read();
    };
    const unsubscribe = bridge.onExecutionChange((changed) => { if (changed === sessionId) refresh(); });
    refresh();
    return () => {
      alive = false;
      unsubscribe();
      refreshRef.current = null;
    };
  }, [bridge, sessionId, refresh]);
  return { executions: data?.sessionId === sessionId ? data?.executions ?? [] : [],
    error: failure?.sessionId === sessionId ? failure?.message : undefined, refresh };
}
