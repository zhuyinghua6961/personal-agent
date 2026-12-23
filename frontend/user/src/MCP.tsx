import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Plug, Plus, X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../dialog';
import { ApiError, type Api } from './conversations';
import './mcp.css';

const path = '/v1/mcp/connections';
const MAX_MCP_TOOLS = 12;
type Tool = { name: string; title: string; description?: string };
export type MCPConnection = {
  id: string; revision: number; name: string; endpoint: string; template?: string;
  enabled: boolean; automatic: boolean; hasToken: boolean; tools: Tool[]; testError?: string;
};
export type MCPSettings = { available: boolean; github: boolean; items: MCPConnection[] };
export type MCPSelection = { mode: 'auto' | 'manual' | 'off'; ids: string[] };
export type MCPReply = { turnId: string; decision: 'allow' | 'allow_conversation' | 'skip' };
export type MCPStep = {
  connectionId?: string; name?: string; tool?: string; mode?: 'auto' | 'manual'; phase?: string;
  confirmation?: 'pending' | 'allowed' | 'skipped'; retryAt?: string; resultCount?: number;
};

const errors: Record<string, string> = {
  MCP_AUTH_FAILED: '授权已失效，请更新凭证。',
  MCP_PERMISSION_DENIED: '当前凭证无权访问该资源。',
  MCP_RATE_LIMITED: '请求过于频繁，请稍后重试。',
  MCP_TIMEOUT: '服务响应超时。',
  MCP_TOOL_FAILED: '工具执行失败。',
  MCP_TOOL_CHANGED: '已选工具当前不可用，工具清单已刷新。',
  MCP_ARGUMENTS_CHANGED: '工具参数已更新，需要按最新清单重新准备此次查询。',
  MCP_CONNECTION_CHANGED: '连接已更新，请重新选择。',
  MCP_CONNECTION_REQUIRED: '请配置或手动选择对应的 MCP 连接。',
  MCP_SOURCE_REQUIRED: '请手动选择要查询的 MCP 数据源。',
  MCP_CONNECTION_FAILED: '无法连接 MCP 服务。',
  MCP_PROTOCOL_ERROR: '服务未返回可用的 MCP 响应。',
  MCP_RESPONSE_LIMIT: '工具响应超出传输大小限制。工具支持分页时，可减少每页条数。',
  MCP_RESULT_LIMIT: '工具结果超出大小限制。工具支持分页时，可减少每页条数。',
  MCP_CONTEXT_LIMIT: '回答上下文不足，此工具结果未使用。',
  MCP_SKILL_UNSUPPORTED: '请新开一轮普通对话使用 MCP 工具。',
  MCP_INVALID_ARGUMENTS: '工具参数不完整或不符合要求。',
};
export const mcpError = (code: string) => errors[code] ?? 'MCP 工具暂不可用。';
const message = (error: unknown) => error instanceof ApiError ? error.message : '操作失败，请重试。';
const body = (method: string, data?: object) => ({ method, body: data && JSON.stringify(data) });

export function MCPConnections({ api, dialog, onClose, onChange, target, visible }: {
  api: Api; dialog: RefObject<HTMLDialogElement | null>; onClose: () => void;
  onChange: (state: MCPSettings) => void; target?: string; visible: boolean;
}) {
  const [state, setState] = useState<MCPSettings>();
  const [editing, setEditing] = useState<MCPConnection>();
  const [name, setName] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [template, setTemplate] = useState('');
  const [token, setToken] = useState('');
  const [removeToken, setRemoveToken] = useState(false);
  const [automatic, setAutomatic] = useState(true);
  const [candidate, setCandidate] = useState<{ candidateId: string; tools: Tool[] }>();
  const [selected, setSelected] = useState<string[]>([]);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const draft = useRef<MCPConnection | undefined>(undefined);
  const pending = useRef(false);
  const listButton = useRef<HTMLButtonElement>(null);
  const autoHelpId = useId();

  function edit(connection: MCPConnection) {
    draft.current = connection;
    setEditing(connection);
    setName(connection.name);
    setEndpoint(connection.endpoint);
    setTemplate(connection.template ?? '');
    setToken('');
    setRemoveToken(false);
    setAutomatic(connection.automatic);
    setSelected(connection.tools.map(({ name }) => name));
    setCandidate(undefined);
    setRemoving(false);
    setError('');
    setNotice('');
  }

  function load() {
    return api<MCPSettings>(path).then((next) => {
      setState(next);
      onChange(next);
      return next;
    });
  }

  useEffect(() => {
    if (!visible) return;
    setBusy('加载');
    setNotice('');
    setError('');
    void load().then((settings) => {
      const match = settings.items.find(({ id }) => id === target);
      if (match) edit(match);
    }).catch((failure) => setError(message(failure))).finally(() => setBusy(''));
  }, [visible, target, api]);

  useEffect(() => {
    const element = dialog.current;
    if (!element || !visible) return;
    return bindDialogLightDismiss(element, () => { if (!pending.current) element.close(); }, () => !pending.current);
  }, [dialog, visible]);

  async function run(action: string, work: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(action);
    setError('');
    setNotice('');
    try { await work(); }
    catch (failure) { setError(message(failure)); }
    finally { pending.current = false; setBusy(''); }
  }

  function returnToList() {
    draft.current = undefined;
    setEditing(undefined);
    setCandidate(undefined);
    setToken('');
    setError('');
    requestAnimationFrame(() => listButton.current?.focus());
  }

  async function test() {
    if (!editing) return;
    let connection = draft.current ?? editing;
    if (!connection.id) {
      const created = await api<{ id: string; revision: number }>(path, body('POST', {}));
      connection = { ...connection, ...created };
      draft.current = connection;
      setEditing(connection);
    }
    const discovered = await api<NonNullable<typeof candidate>>(path + '/' + connection.id + '/test', body('POST', {
      name: name.trim(), endpoint: template ? '' : endpoint.trim(), template, revision: connection.revision,
      ...(removeToken ? { token: '' } : token ? { token } : {}),
    }));
    setCandidate(discovered);
    setSelected((old) => old.filter((tool) => discovered.tools.some(({ name }) => name === tool)));
    setNotice(discovered.tools.length ? '连接测试通过。' : '服务没有返回可用工具。');
  }

  const changeConfiguration = () => { setCandidate(undefined); setNotice(''); };
  return <dialog ref={dialog} className="profile-dialog mcp-dialog" aria-labelledby="mcp-settings-heading"
    onCancel={(event) => { event.stopPropagation(); if (busy) event.preventDefault(); }}
    onKeyDown={(event) => event.stopPropagation()}
    onClose={() => { returnToList(); onClose(); }}>
    <div className="profile-heading">
      <h2 id="mcp-settings-heading" className="dialog-title-with-icon"><Plug size={17} aria-hidden="true" /> MCP 连接</h2>
      <button type="button" className="icon-button" aria-label="关闭 MCP 连接" disabled={!!busy} onClick={() => dialog.current?.close()}><X size={18} /></button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="account-notice" role="status">{notice}</p>}
    {busy && <p className="muted" role="status">正在{busy}…</p>}
    {!busy && !state && error && <button type="button" onClick={() => void run('加载', async () => { await load(); })}>重试</button>}
    {state && !state.available && <p className="muted">当前部署尚未启用 MCP 连接。</p>}
    {state?.available && !editing && <>
      {state.items.filter(({ name }) => name).map((connection) => <div key={connection.id} className="mcp-connection-row">
        <div><strong>{connection.name}</strong><small>{connection.enabled ? '已启用' : '已停用'} · {connection.tools.length} 个工具{connection.automatic ? ' · 自动匹配' : ''}</small></div>
        <button type="button" disabled={!!busy} onClick={() => edit(connection)}>配置</button>
      </div>)}
      {!state.items.some(({ name }) => name) && <p className="muted">暂无 MCP 连接。</p>}
      <div className="preferences-actions"><button ref={listButton} type="button" className="primary" disabled={!!busy}
        onClick={() => edit({ id: '', revision: 0, name: '', endpoint: '', enabled: false, automatic: true, tools: [], hasToken: false })}>
        <Plus size={15} aria-hidden="true" /> 添加连接
      </button></div>
    </>}
    {editing && <form className="account-form" onSubmit={(event) => { event.preventDefault(); void run('测试连接', test); }}>
      <label>来源<select value={template} disabled={!!busy || !!editing.name} onChange={(event) => {
        const next = event.target.value;
        setTemplate(next);
        if (next && !name) setName('GitHub');
        changeConfiguration();
      }}><option value="">自定义服务</option>{(state?.github || template) && <option value="github">GitHub</option>}</select></label>
      <label>连接名称<input value={name} maxLength={64} required disabled={!!busy} onChange={(event) => { setName(event.target.value); changeConfiguration(); }} /></label>
      {!template && <label>MCP 地址<input type="url" value={endpoint} placeholder="https://" required disabled={!!busy} onChange={(event) => { setEndpoint(event.target.value); changeConfiguration(); }} /></label>}
      <label>{template ? 'GitHub 访问令牌' : 'Bearer Token'}
        <input type="password" autoComplete="new-password" value={token} maxLength={4096}
          placeholder={editing.hasToken ? '已配置，填写新值可替换' : template ? '输入访问令牌' : '可选'}
          disabled={!!busy || removeToken} onChange={(event) => { setToken(event.target.value); changeConfiguration(); }} />
      </label>
      {!template && editing.hasToken && <label className="mcp-check mcp-check-plain">
        <input type="checkbox" checked={removeToken} disabled={!!busy}
          onChange={(event) => { setRemoveToken(event.target.checked); changeConfiguration(); }} />
        <span>清除已保存的凭证</span>
      </label>}
      <label className="mcp-check mcp-auto-option">
        <input type="checkbox" checked={automatic} disabled={!!busy} aria-describedby={autoHelpId}
          onChange={(event) => setAutomatic(event.target.checked)} />
        <span>
          <span className="mcp-option-title">允许聊天自动匹配</span>
          <small id={autoHelpId}>自动模式下可将已选工具纳入候选；自定义工具调用前仍需逐次确认。</small>
        </span>
      </label>
      {candidate && candidate.tools.length > 0 && <fieldset className="mcp-tool-list">
        <legend className="mcp-tool-legend">
          <span className="mcp-tool-legend-row">
            <span>可用工具</span>
            <span className="mcp-tool-count" data-limit={selected.length >= MAX_MCP_TOOLS ? 'true' : undefined}>
              已选 {selected.length} / {MAX_MCP_TOOLS}{selected.length >= MAX_MCP_TOOLS ? '（已达上限）' : ''}
            </span>
          </span>
        </legend>
        <div className="mcp-tool-scroll">
          {candidate.tools.map((tool) => {
            const checked = selected.includes(tool.name);
            const disabled = !!busy || selected.length >= MAX_MCP_TOOLS && !checked;
            return <label key={tool.name} className="mcp-check mcp-tool-item">
              <input type="checkbox" checked={checked} disabled={disabled}
                onChange={(event) => setSelected((old) => event.target.checked ? [...old, tool.name] : old.filter((item) => item !== tool.name))} />
              <span>
                <span className="mcp-option-title">{tool.title}</span>
                {tool.description && <small title={tool.description}>{tool.description}</small>}
              </span>
            </label>;
          })}
        </div>
      </fieldset>}
      {removing ? <div className="preferences-actions">
        <span>删除连接并撤销后续调用权限？</span>
        <button type="button" disabled={!!busy} onClick={() => setRemoving(false)}>取消</button>
        <button type="button" className="danger-button" disabled={!!busy} onClick={() => void run('删除', async () => {
          await api(path + '/' + editing.id, body('DELETE')); returnToList(); await load();
        })}>确认删除</button>
      </div> : <div className="preferences-actions">
        <button type="button" disabled={!!busy} onClick={returnToList}>返回</button>
        {editing.name && <>
          <button type="button" disabled={!!busy} onClick={() => void run('更新', async () => {
            await api(path + '/' + editing.id, body('PUT', { revision: editing.revision, enabled: !editing.enabled }));
            returnToList(); await load();
          })}>{editing.enabled ? '停用' : '启用'}</button>
          <button type="button" className="danger-button" disabled={!!busy} onClick={() => setRemoving(true)}>删除</button>
        </>}
        <button type="submit" disabled={!!busy}>测试并发现工具</button>
        <button type="button" className="primary" disabled={!!busy || !candidate && (!editing.name || automatic === editing.automatic) || !!candidate && !selected.length}
          onClick={() => void run('保存', async () => {
            await api(path + '/' + editing.id, body('PUT', {
              revision: editing.revision, automatic,
              ...(candidate && { candidateId: candidate.candidateId, tools: selected }),
            }));
            returnToList(); await load(); setNotice('连接已保存。');
          })}>保存</button>
      </div>}
    </form>}
  </dialog>;
}

type MCPCallPreview = { target: string; tool: string; arguments: Record<string, unknown> };

function MCPCallDetails({ call, label }: { call: MCPCallPreview; label: string }) {
  return <>
    <strong>{label} · {call.tool}</strong><small>{call.target}</small>
    <pre tabIndex={0} aria-label="待发送参数">{JSON.stringify(call.arguments, null, 2)}</pre>
  </>;
}

type AgentMCPCall = MCPCallPreview & { id: string; agent: string; sessionId?: string; source: string };

export function AgentMCPConfirmations({ api, conversationId, turnId, revision, returnFocus }: {
  api: Api; conversationId: string; turnId: string; revision: number; returnFocus: RefObject<HTMLElement | null>;
}) {
  const path = `/v1/conversations/${conversationId}/turns/${turnId}/agent-confirmations`;
  const [calls, setCalls] = useState<AgentMCPCall[]>([]);
  const [allowConversation, setAllowConversation] = useState(false);
  const [handled, setHandled] = useState<string[]>([]);
  const [failure, setFailure] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    void api<{ calls: AgentMCPCall[]; allowConversation?: boolean }>(path, { signal: request.signal })
      .then(({ calls, allowConversation }) => {
        if (request.signal.aborted) return;
        setCalls(calls);
        setAllowConversation(!!allowConversation);
        setFailure('');
      }).catch((error) => {
        if (!request.signal.aborted) setFailure(message(error));
      });
    return () => request.abort();
  }, [api, path, revision, retry]);

  const pending = calls.filter(({ id }) => !handled.includes(id));
  if (pending.length === 0 && !failure) return null;
  return <section className="clarification-panel mcp-confirmation agent-mcp-confirmations" aria-label="确认本轮 MCP 调用">
    <strong>确认本轮 MCP 调用</strong>
    {failure && <p className="error" role="alert">{failure} <button type="button" onClick={() => setRetry((value) => value + 1)}>重试</button></p>}
    {pending.map((call) => <AgentMCPConfirmation key={call.id} api={api} call={call} path={path}
      allowConversation={allowConversation} returnFocus={returnFocus} onDone={() => setHandled((ids) => [...ids, call.id])} />)}
  </section>;
}

function AgentMCPConfirmation({ api, call, path, allowConversation, onDone, returnFocus }: {
  api: Api; call: AgentMCPCall; path: string; allowConversation: boolean; onDone: () => void; returnFocus: RefObject<HTMLElement | null>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  const card = useRef<HTMLElement>(null);
  const focused = useRef(false);
  useEffect(() => () => {
    if (focused.current && document.activeElement === document.body) returnFocus.current?.focus({ preventScroll: true });
  }, [returnFocus]);

  async function decide(decision: MCPReply['decision']) {
    if (submitting) return;
    setFailure('');
    setSubmitting(true);
    try {
      await api(`${path}/${call.id}`, { method: 'POST', body: JSON.stringify({ decision }) });
      if (card.current?.contains(document.activeElement)) returnFocus.current?.focus({ preventScroll: true });
      onDone();
    } catch (error) {
      setFailure(message(error));
    } finally {
      setSubmitting(false);
    }
  }

  return <article ref={card} className="mcp-confirmation-call" aria-label={`${call.agent} · ${call.tool}`}
    onFocus={() => { focused.current = true; }}
    onBlur={(event) => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = false; }}>
    <MCPCallDetails call={call} label={`${call.agent} · ${call.source}`} />
    {failure && <p className="error" role="alert">{failure}</p>}
    <div className="preferences-actions">
      <button type="button" aria-disabled={submitting} onClick={() => void decide('skip')}>跳过</button>
      <button type="button" className="primary" aria-disabled={submitting} onClick={() => void decide('allow')}>
        {submitting ? '正在提交…' : '允许本次'}
      </button>
      {allowConversation && <button type="button" aria-disabled={submitting} onClick={() => void decide('allow_conversation')}>
        允许，本会话不再询问
      </button>}
    </div>
  </article>;
}

export function MCPConfirmation({ api, conversationId, turnId, disabled, onDecide }: {
  api: Api; conversationId: string; turnId: string; disabled: boolean;
  onDecide: (reply: MCPReply) => Promise<string | undefined>;
}) {
  const [details, setDetails] = useState<{ calls: (MCPCallPreview & { name: string })[]; allowConversation?: boolean }>();
  const calls = details?.calls;
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void api<NonNullable<typeof details>>('/v1/conversations/' + conversationId + '/turns/' + turnId + '/mcp-confirmation', { signal: request.signal })
      .then(setDetails).catch((failure) => { if (!request.signal.aborted) setError(message(failure)); });
    return () => request.abort();
  }, [api, conversationId, turnId]);

  async function decide(decision: MCPReply['decision']) {
    if (disabled || submitting) return;
    setSubmitting(true);
    setError('');
    try { setError(await onDecide({ turnId, decision }) ?? ''); }
    finally { setSubmitting(false); }
  }
  return <section className="clarification-panel mcp-confirmation" aria-label="确认 MCP 调用">
    <strong>确认 MCP 调用</strong>
    {error && <p className="error" role="alert">{error}</p>}
    {!calls && !error && <p role="status">正在读取调用信息…</p>}
    {calls?.length ? <>
      <p>工具由外部服务执行。确认后会将以下参数发送给对应服务。</p>
      {calls.map((call, index) => <div key={index} className="mcp-confirmation-call">
        <MCPCallDetails call={call} label={call.name} />
      </div>)}
      <div className="preferences-actions">
        <button type="button" disabled={disabled || submitting} onClick={() => void decide('skip')}>跳过</button>
        <button type="button" className="primary" disabled={disabled || submitting} onClick={() => void decide('allow')}>允许本次</button>
        {details?.allowConversation && <button type="button" disabled={disabled || submitting} onClick={() => void decide('allow_conversation')}>
          允许，本会话不再询问
        </button>}
      </div>
    </> : null}
  </section>;
}
