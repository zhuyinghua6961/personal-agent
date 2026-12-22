import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { File, FolderOpen, ShieldAlert } from 'lucide-react';
import { ConfirmDialog } from '../ConfirmDialog';
import { LocalTurnCommands } from './LocalTurnCommands';
import { LocalArtifactPreview } from './LocalArtifactPreview';
import type {
  ArtifactPreview, ArtifactRequest, DesktopLocalBridge, ExecutionKind, ExecutionState, FileInvocation, FileOutput,
  LocalExecution, LocalFileAction, LocalTurn,
} from './contract';

const actions = {
  list: '列出目录', search: '查找文件', read: '读取文本', create: '新建文件',
  modify: '修改文本', overwrite: '覆盖文件', delete: '删除',
} satisfies Record<LocalFileAction['kind'], string>;
const labels: Record<ExecutionKind, string> = {
  ...actions, command: '启动命令', network: '联网', model: '调用模型', skills: 'Skills', mcp: 'MCP',
};
const states: Record<ExecutionState, string> = {
  started: '已发起', pending: '待审批', allowed: '已允许', denied: '已拒绝', expired: '已失效',
  succeeded: '执行成功', failed: '执行失败', running: '运行中', stopping: '停止中',
  cancelled: '已取消', interrupted: '已中断',
};
const effects = { unchanged: '目标未更改', written: '已写入', deleted: '已删除', partial: '部分完成', unknown: '结果未知' };
const connectionError = '无法连接桌面本地服务。可保留原操作并重试。';

export function LocalTurnFiles({ bridge, sessionId, turn, executions, refresh }: {
  bridge: DesktopLocalBridge; sessionId: string; turn: LocalTurn; executions: LocalExecution[]; refresh: () => void;
}) {
  const scope = { sessionId, turnId: turn.id };
  const [kind, setKind] = useState<LocalFileAction['kind']>('list');
  const [path, setPath] = useState('');
  const [query, setQuery] = useState('');
  const [content, setContent] = useState('');
  const [find, setFind] = useState('');
  const [paths, setPaths] = useState('');
  const [recursive, setRecursive] = useState(false);
  const [output, setOutput] = useState<FileOutput>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const cancelTrigger = useRef<HTMLButtonElement>(null);
  const sending = useRef(false);
  const retry = useRef<{ key: string; input: FileInvocation }>(null);
  const summary = useRef<HTMLElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const id = useId();
  const stopped = turn.cancelled || cancelled;
  const stopping = executions.some(({ state }) => state === 'stopping');
  const isWrite = kind === 'create' || kind === 'modify' || kind === 'overwrite';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending.current || stopped) return;
    const target = path || '.';
    let action: LocalFileAction;
    if (kind === 'delete') action = { kind, paths: paths.split(/\r?\n/).filter((part) => part.trim()), recursive };
    else if (kind === 'search') action = { kind, path: target, query };
    else if (kind === 'modify') action = { kind, path: target, content, find };
    else if (kind === 'create' || kind === 'overwrite') action = { kind, path: target, content };
    else action = { kind, path: target };
    const key = JSON.stringify(action);
    if (retry.current?.key !== key) retry.current = { key, input: { ...scope, id: crypto.randomUUID(), action } };
    sending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await bridge.runFile(retry.current.input);
      if (result.ok) {
        setOutput(result.value.output);
        setNotice(result.value.repeated && !result.value.output ? '已返回原操作的状态。' :
          result.value.execution.state === 'pending' ? '申请已发起。请在本轮审批卡片查看。' : states[result.value.execution.state]);
      } else setError(result.message);
      retry.current = null;
    } catch {
      setError(connectionError);
    } finally {
      sending.current = false;
      setBusy(false);
      refresh();
    }
  }

  async function cancel() {
    if (cancelling) return;
    setCancelling(true);
    setCancelError('');
    try {
      const answer = await bridge.cancelTurn(scope);
      if (!answer.ok) {
        setCancelError(answer.message);
        return;
      }
      setCancelled(true);
      setConfirmCancel(false);
      requestAnimationFrame(() => summary.current?.focus());
    } catch {
      setCancelError(connectionError);
    } finally {
      setCancelling(false);
      refresh();
    }
  }

  return <>
    <LocalTurnCommands bridge={bridge} sessionId={sessionId} turn={turn} stopped={stopped}
      executions={executions} refresh={refresh} />
    <details className="local-file-tools">
      <summary ref={summary}>本地文件工具</summary>
      {stopped ? <p role="status">{stopping ? '正在停止本轮…' : '本轮已取消。请在新轮次继续文件操作。'}</p> : <>
        <p className="muted local-path">相对路径基于本轮工作区：{turn.workspacePath ?? '未绑定工作区，请使用绝对路径'}</p>
        <form onSubmit={(event) => void submit(event)} aria-label="本地文件工具">
          <fieldset disabled={busy} className="local-file-fields">
            <label htmlFor={id + '-kind'}>文件操作</label>
            <select ref={select} id={id + '-kind'} value={kind}
              onChange={(event) => { setKind(event.target.value as LocalFileAction['kind']); setError(''); }}>
              {Object.entries(actions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            {kind === 'delete' ? <>
              <label htmlFor={id + '-paths'}>删除路径（每行一个）</label>
              <textarea id={id + '-paths'} required rows={3} maxLength={82000} value={paths} onChange={(event) => setPaths(event.target.value)} />
              <label className="local-file-check"><input type="checkbox" checked={recursive} onChange={(event) => setRecursive(event.target.checked)} />同时删除目录内容</label>
            </> : <>
              <label htmlFor={id + '-path'}>{kind === 'list' || kind === 'search' ? '目录路径' : '文件路径'}</label>
              <input id={id + '-path'} value={path} required={kind !== 'list' && kind !== 'search'} maxLength={4096}
                onChange={(event) => setPath(event.target.value)} />
            </>}
            {kind === 'search' && <label>文件名包含<input required value={query} maxLength={256} onChange={(event) => setQuery(event.target.value)} /></label>}
            {kind === 'modify' && <label>原文（须恰好出现一次）<textarea required value={find} rows={2}
              maxLength={1048576} onChange={(event) => setFind(event.target.value)} /></label>}
            {isWrite && <label>{kind === 'modify' ? '替换为' : '文件内容'}<textarea value={content} rows={4}
              maxLength={1048576} onChange={(event) => setContent(event.target.value)} /></label>}
            <div className="local-file-buttons"><button type="submit" className="primary">{busy ? '处理中…' : '运行文件操作'}</button></div>
          </fieldset>
        </form>
      </>}
      {error && <p role="alert" className="error">{error}</p>}
      <p role="status">{notice}</p>
      {output && <div className="local-file-output">
        <p className="local-path">{output.path}</p>
        {output.truncated && <p role="status">已达显示上限。请缩小范围后重试。</p>}
        {'text' in output ? <pre tabIndex={0}>{output.text || '空文件'}</pre> : <>
          {output.inaccessible > 0 && <p>有 {output.inaccessible} 个目录无法访问或已变化。</p>}
          {output.entries.length === 0 ? <p>没有匹配文件或目录。</p> : <ul>
            {output.entries.map((entry) => <li key={entry.path}>
              {entry.kind === 'directory' ? <FolderOpen size={14} aria-hidden /> : <File size={14} aria-hidden />}
              {entry.kind === 'other' || stopped ? <span>{entry.path}</span> : <button type="button" onClick={() => {
                setKind(entry.kind === 'directory' ? 'list' : 'read');
                setPath(entry.path);
                select.current?.focus();
              }}>{entry.path}</button>}
            </li>)}
          </ul>}
        </>}
      </div>}
    </details>
    {!stopped && <button ref={cancelTrigger} type="button"
      onClick={() => { setCancelError(''); setConfirmCancel(true); }}>取消本轮执行</button>}
    {executions.map((execution) => <ExecutionCard key={execution.id} execution={execution} bridge={bridge} refresh={refresh} />)}
    <ConfirmDialog open={confirmCancel} title="取消本轮执行" message="本轮的模型、联网和本机操作将停止，待审批操作将失效。已完成的文件操作仍保留。"
      confirmLabel="取消本轮" cancelLabel="返回" danger busy={cancelling} error={cancelError}
      onCancel={() => { setConfirmCancel(false); requestAnimationFrame(() => cancelTrigger.current?.focus()); }}
      onConfirm={() => void cancel()} />
  </>;
}

function ExecutionCard({ execution, bridge, refresh }: {
  execution: LocalExecution; bridge: DesktopLocalBridge; refresh: () => void;
}) {
  const [approving, setApproving] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState('');
  const [decisionNotice, setDecisionNotice] = useState('');
  const heading = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = execution.state === 'pending' && !execution.command;
  const command = execution.command?.process;

  function closeApproval() {
    setApproving(false);
    requestAnimationFrame(() => (trigger.current ?? heading.current)?.focus());
  }

  useLayoutEffect(() => {
    if (approving && !pending) {
      setApproving(false);
      requestAnimationFrame(() => heading.current?.focus());
    }
  }, [pending, approving]);

  async function decide(decision: 'allow' | 'deny') {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const { id, sessionId, turnId } = execution;
      const result = await bridge.decideFile({ id, sessionId, turnId, decision });
      if (result.ok) {
        if (result.value.repeated) setDecisionNotice('该审批已有结果，已返回原操作的状态。');
        closeApproval();
      } else setError(result.message);
    } catch {
      setError(connectionError);
    } finally {
      sending.current = false;
      setBusy(false);
      refresh();
    }
  }

  const state = execution.events.at(-1);
  const targetList = <ul className="local-execution-targets">
    {execution.targets.map((target, index) => <li key={index}>
      <strong>{labels[target.effect as ExecutionKind] ?? target.effect}</strong>
      <span className="local-path">{target.path}</span>
      {target.requested && <span className="local-path">请求路径：{target.requested}</span>}
    </li>)}
  </ul>;
  return <section className="local-execution" aria-label={labels[execution.kind] + '执行记录'}>
    <div className="local-execution-heading" aria-live="polite">
      {pending && <ShieldAlert size={16} aria-hidden />}
      <strong ref={heading} tabIndex={-1}>{labels[execution.kind]} · {states[execution.state]}</strong>
      {pending && <button type="button" ref={trigger} onClick={() => { setApproving(true); setError(''); }}>查看审批</button>}
    </div>
    {execution.call && <div className="local-file-output">
      <p className="local-path">{execution.call.name}{execution.call.durationMs !== undefined && ` · ${execution.call.durationMs} ms`}
        {execution.call.code && ` · ${execution.call.code}`}</p>
      {execution.call.sources?.length ? <ul>{execution.call.sources.map(({ url, title }, index) =>
        <li key={url + index}><a href={url} target="_blank" rel="noreferrer">{title || url}</a></li>)}</ul> : null}
      {execution.call.result && <details><summary>结果</summary><pre tabIndex={0}>{execution.call.result}</pre></details>}
    </div>}
    {execution.targets.length > 0 && targetList}
    {command && <div className="local-file-output">
      <p className="local-path">{[command.executable, ...command.args].join(' ')}{command.inputPath && ` · ${command.inputPath}`}</p>
      <p className="local-path">{command.cwd}</p>
      {execution.command?.processFromAttemptId && <p>沿用上次尝试的输出。</p>}
      {!command.startedAt && <p>命令尚未启动。</p>}
      {command.exitCode !== null && <p>退出码 {command.exitCode}</p>}
      {command.stdout && <pre aria-label="标准输出" tabIndex={0}>{command.stdout}</pre>}
      {command.stderr && <pre aria-label="标准错误" tabIndex={0}>{command.stderr}</pre>}
      {(command.stdoutTruncated || command.stderrTruncated) && <p>输出达到记录上限，已截断。</p>}
    </div>}
    {state?.message && (command || !execution.results.some(({ message }) => message)) && <p>{state.message}</p>}
    {decisionNotice && <p role="status">{decisionNotice}</p>}
    {execution.results.length > 0 && <ul className="local-execution-results">
      {execution.results.map((result, index) => <li key={index} className={result.message ? 'error' : undefined}>
        {execution.results.length > 1 && <span className="local-path">{result.path} · </span>}{effects[result.effect]}
        {result.completed !== undefined && `（${result.completed} 项）`}{result.message && `。${result.message}`}
      </li>)}
    </ul>}
    {execution.artifacts.map((artifact, index) => <ArtifactCard key={index} execution={execution} index={index} name={artifact.name} bridge={bridge} />)}
    <details>
      <summary>执行过程</summary>
      <ol className="local-execution-events">
        {execution.events.map((event, index) => <li key={index}>
          <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString()}</time> {states[event.state]}{event.message && ` · ${event.message}`}
        </li>)}
      </ol>
    </details>
    {approving && pending && <ConfirmDialog open title="批准本次文件操作" message={targetList}
      confirmLabel="仅允许本次" cancelLabel="拒绝" danger busy={busy} error={error} onDismiss={closeApproval}
      onConfirm={() => void decide('allow')} onCancel={() => void decide('deny')} />}
  </section>;
}

function ArtifactCard({ execution, index, name, bridge }: {
  execution: LocalExecution; index: number; name: string; bridge: DesktopLocalBridge;
}) {
  const [preview, setPreview] = useState(false);
  const [file, setFile] = useState<ArtifactPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const loading = useRef(false);

  async function access(action: ArtifactRequest['action']) {
    if (loading.current) return;
    setError('');
    setBusy(true);
    loading.current = true;
    if (action === 'preview') { setFile(undefined); setPreview(true); }
    try {
      const { id, sessionId, turnId } = execution;
      const result = await bridge.artifact({ id, sessionId, turnId, index, action });
      if (result.ok && result.value) setFile(result.value);
      if (!result.ok) setError(result.message);
    } catch {
      setError(connectionError);
    } finally {
      setBusy(false);
      loading.current = false;
    }
  }

  return <div className="local-artifact">
    <strong>{name}</strong>
    <div className="local-file-buttons">
      <button type="button" ref={previewTrigger} disabled={busy} onClick={() => void access('preview')}>预览产物</button>
      <button type="button" disabled={busy} onClick={() => void access('open')}>系统打开</button>
      <button type="button" disabled={busy} onClick={() => void access('reveal')}>定位文件</button>
    </div>
    {error && !preview && <p className="error" role="alert">{error}</p>}
    {preview && <LocalArtifactPreview file={file} loading={busy} error={error} name={name} close={() => {
      setPreview(false);
      requestAnimationFrame(() => previewTrigger.current?.focus());
    }} />}
  </div>;
}
