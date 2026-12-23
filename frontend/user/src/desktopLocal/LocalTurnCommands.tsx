import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { CommandCapability, CommandInvocation, CommandRetry, CommandSpec, CommandTool, DesktopLocalBridge,
  LocalExecution, LocalTurn } from './contract';

const tools: Record<CommandTool, string> = {
  read: '读取文件（cat）', count: '统计字节（wc）', uppercase: '转换 ASCII 大写（tr）',
  match: '搜索固定文本（grep）', git_status: '查看仓库状态（git status）',
  git_diff: '查看未暂存变更（git diff）', rg: '搜索项目文本（rg）', wait: '等待（sleep）', probe: '检查沙箱写入阻断',
};

export function LocalTurnCommands({ bridge, sessionId, turn, stopped, executions, refresh }: {
  bridge: DesktopLocalBridge; sessionId: string; turn: LocalTurn; stopped: boolean;
  executions: LocalExecution[]; refresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [capability, setCapability] = useState<CommandCapability>();
  const [tool, setTool] = useState<CommandTool>('read');
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [saveKind, setSaveKind] = useState<'' | 'create' | 'overwrite'>('');
  const [savePath, setSavePath] = useState('');
  const [deletePath, setDeletePath] = useState('');
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [check, setCheck] = useState(0);
  const sending = useRef(false);
  const request = useRef<{ key: string; id: string }>(null);
  const commands = executions.filter(({ command }) => Boolean(command));
  const active = commands.some(({ state }) => ['started', 'running', 'pending', 'stopping'].includes(state));

  useEffect(() => {
    if (!open || stopped) return;
    let alive = true;
    setChecking(true);
    setError('');
    void bridge.commandCapability({ sessionId, turnId: turn.id }).then((result) => {
      if (!alive) return;
      if (result.ok) setCapability(result.value);
      else {
        setCapability(undefined);
        setError(result.message);
      }
    }).catch(() => {
      if (alive) {
        setCapability(undefined);
        setError('无法查询桌面命令能力。');
      }
    }).finally(() => { if (alive) setChecking(false); });
    return () => { alive = false; };
  }, [bridge, sessionId, turn.id, open, stopped, check]);

  async function send(spec: CommandSpec | undefined, previousId?: string) {
    if (sending.current || stopped || !capability?.available || active) return;
    const key = JSON.stringify([spec, previousId]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    const scope = { sessionId, turnId: turn.id, id: request.current.id };
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = previousId
        ? await bridge.retryCommand({ ...scope, previousId } satisfies CommandRetry)
        : await bridge.runCommand({ ...scope, spec: spec! } satisfies CommandInvocation);
      if (!result.ok) {
        setError(result.message);
        if (result.code === 'WORKSPACE_INVALID' || result.code === 'PLATFORM_UNAVAILABLE' || result.code === 'NO_WORKSPACE') {
          setCapability({ available: false, code: result.code, message: result.message });
        }
      }
      request.current = null;
    } catch {
      setError('无法连接桌面命令执行器。可保留原操作并重试。');
    } finally {
      sending.current = false;
      setBusy(false);
      refresh();
    }
  }

  const canSave = tool !== 'wait' && tool !== 'probe';
  const needsQuery = tool === 'match' || tool === 'rg';
  function submit(event: FormEvent) {
    event.preventDefault();
    void send({
      tool, input: tool === 'git_status' ? '.' : input, query: needsQuery ? query : undefined,
      save: canSave && saveKind ? { kind: saveKind, path: savePath } : undefined,
      deletePath: tool !== 'probe' && deletePath.trim() ? deletePath : undefined,
    });
  }

  return <details className="local-file-tools" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>本地命令</summary>
    {stopped ? <p role="status">本轮已停止。请在新轮次启动命令。</p> : <>
      {checking && <p role="status">正在检查命令能力…</p>}
      {capability?.available === false && <p role="status">{capability.message}</p>}
      {!checking && !capability?.available && <button type="button" onClick={() => setCheck((value) => value + 1)}>重新检查</button>}
      {capability?.available && <>
        <p className="muted local-path">本轮工作目录 {capability.cwd}</p>
        <p className="muted">可运行列表中的命令。保存和删除由文件工具执行，区外保存和删除需要审批。当前支持文件保存，移动和重命名入口尚未开放。</p>
      </>}
      <form onSubmit={submit} aria-label="本地命令">
        <fieldset className="local-file-fields" disabled={checking || busy || active || !capability?.available}>
          <label>命令<select value={tool} onChange={(event) => setTool(event.target.value as CommandTool)}>
            {Object.entries(tools).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select></label>
          {tool !== 'git_status' && <label>{tool === 'wait' ? '等待秒数（1–60）' : '输入路径'}
            <input required value={input} maxLength={4096} onChange={(event) => setInput(event.target.value)} />
          </label>}
          {needsQuery && <label>匹配文本<input required value={query} maxLength={256}
            onChange={(event) => setQuery(event.target.value)} /></label>}
          {canSave && <label>保存输出<select value={saveKind} onChange={(event) => setSaveKind(event.target.value as typeof saveKind)}>
            <option value="">保留在执行记录</option>
            <option value="create">新建文件</option>
            <option value="overwrite">覆盖文件</option>
          </select></label>}
          {canSave && saveKind && <label>保存路径<input required value={savePath} maxLength={4096}
            onChange={(event) => setSavePath(event.target.value)} /></label>}
          {tool !== 'probe' && <label>最后删除的路径（可选）<input value={deletePath} maxLength={4096}
            onChange={(event) => setDeletePath(event.target.value)} /></label>}
          <button className="primary" type="submit">{busy ? '正在提交…' : '运行命令'}</button>
        </fieldset>
      </form>
      {commands.filter(({ id, state, command }) =>
        ['failed', 'interrupted', 'denied', 'expired'].includes(state) && !command?.specRedacted && command?.process?.end !== 'cleanup-unconfirmed' &&
        !commands.some(({ command }) => command?.previousId === id),
      ).map((execution) => <button key={execution.id} type="button" disabled={busy || active || checking || !capability?.available}
        onClick={() => void send(undefined, execution.id)}>
        重试 {tools[execution.command!.spec.tool]} · {execution.events[0]?.at && new Date(execution.events[0].at).toLocaleTimeString()}
      </button>)}
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </details>;
}
