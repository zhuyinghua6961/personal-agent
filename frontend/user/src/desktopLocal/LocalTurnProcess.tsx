import { useEffect, useState } from 'react';
import { Brain, ChevronDown, File, ListTree, Search, Terminal } from 'lucide-react';
import { safeExternalLink } from '../links';
import { TurnProcessDisclosure, turnDuration } from '../TurnProcess';
import { ArtifactCard } from './LocalTurnFiles';
import type { CommandEnd, DesktopLocalBridge, ExecutionState, LocalExecution, LocalModelStatus, LocalTurn } from './contract';

const labels: Record<LocalExecution['kind'], string> = {
  list: '列出目录', search: '查找文件', read: '读取文件', create: '新建文件', modify: '修改文件',
  overwrite: '覆盖文件', delete: '删除文件', command: '运行命令', model: '调用模型',
  network: '联网', skills: 'Skill', mcp: 'MCP',
};
const stateLabels: Record<ExecutionState, string> = {
  started: '计划', pending: '待审批', allowed: '已允许', running: '运行中', stopping: '停止中',
  succeeded: '已完成', failed: '失败', denied: '已拒绝 · 已跳过', expired: '审批已过期 · 已跳过',
  cancelled: '已取消', interrupted: '已中断',
};
const endLabels: Record<CommandEnd, string> = {
  exited: '已完成', nonzero: '非零退出', signalled: '信号终止', timeout: '已超时', cancelled: '已取消',
  'launch-failed': '未启动', 'sandbox-blocked': '沙箱拦截', 'sandbox-unavailable': '沙箱不可用',
  'workspace-invalid': '工作区失效', interrupted: '已中断', 'cleanup-unconfirmed': '进程清理未确认',
};
const effectLabels = {
  unchanged: '目标未改变', read: '已读取', written: '已写入', deleted: '已删除',
  skipped: '已跳过', partial: '部分完成', unknown: '结果待核对',
};

type Attempt = { id: string; model?: LocalModelStatus; steps: LocalExecution[] };

function listAttempts(turn: LocalTurn, records: LocalExecution[]): Attempt[] {
  const attempts = new Map<string, Attempt>();
  const byId = new Map(records.map((record) => [record.id, record]));
  const localCalls = new Set(records.flatMap((record) => {
    const id = record.modelCallId ?? (record.command && record.call?.id);
    return id ? [record.attemptId + '/' + id] : [];
  }));
  const linked = new Set(records.flatMap((record) => {
    if (!record.call || record.targets.length || record.command) return [];
    const explicit = record.call.executionId && byId.get(record.call.executionId);
    const sameAttempt = explicit && explicit.id !== record.id && explicit.attemptId === record.attemptId;
    const sameCall = record.call.id && localCalls.has(record.attemptId + '/' + record.call.id);
    return sameAttempt || sameCall ? [record.id] : [];
  }));
  for (const record of records) {
    if (linked.has(record.id)) continue;
    const id = record.attemptId ?? record.id;
    let attempt = attempts.get(id);
    if (!attempt) attempts.set(id, attempt = { id, steps: [] });
    attempt.steps.push(record);
  }
  for (const model of turn.modelAttempts ?? (turn.modelRun ? [turn.modelRun] : [])) {
    const attempt = attempts.get(model.id);
    if (attempt) attempt.model = model;
    else attempts.set(model.id, { id: model.id, model, steps: [] });
  }
  return [...attempts.values()].sort((a, b) => (startOf(a) ?? '').localeCompare(startOf(b) ?? ''));
}

function startOf(attempt: Attempt) {
  return attempt.model?.startedAt ?? attempt.steps[0]?.events[0]?.at;
}

function isActive(state: ExecutionState) {
  return state === 'running' || state === 'pending' || state === 'started' || state === 'allowed' || state === 'stopping';
}

function attemptState({ model, steps }: Attempt): ExecutionState {
  if (steps.some(({ state }) => state === 'pending')) return 'pending';
  if (steps.some(({ state }) => state === 'stopping')) return 'stopping';
  if (model) return model.status;
  if (steps.some(({ state }) => state === 'running')) return 'running';
  if (steps.some(({ state }) => state === 'started' || state === 'allowed')) return 'started';
  return steps.find(({ command }) => command)?.state ?? steps.at(-1)?.state ?? 'succeeded';
}

function elapsed(start: string | undefined, end: string | undefined, active: boolean, now: number) {
  const begin = Date.parse(start ?? '');
  const finish = active ? now : Date.parse(end ?? '');
  return Number.isFinite(begin) && Number.isFinite(finish) ? Math.max(0, finish - begin) : undefined;
}

function finishOf(attempt: Attempt) {
  return attempt.model?.finishedAt ?? attempt.steps.map(({ events }) => events.at(-1)?.at ?? '').sort().at(-1);
}

function formatElapsed(ms?: number) {
  return ms === undefined ? undefined : turnDuration(ms);
}

function stepState(step: LocalExecution) {
  const process = step.command?.process;
  if (process?.end && process.end !== 'exited') return endLabels[process.end] ?? stateLabels[step.state];
  if (step.call?.reused) return '沿用上次结果';
  if (step.kind === 'command' && !process?.startedAt && step.state === 'failed') return '未启动';
  if (step.results.some(({ code }) => code === 'POLICY_UNDECIDED')) return '权限拦截';
  if (process && !process.startedAt && step.state === 'running') return '计划';
  return stateLabels[step.state];
}

function stepTitle(step: LocalExecution) {
  const process = step.command?.process;
  if (step.command?.spec.tool === 'mcp_list') return '本机 MCP · 列出工具';
  if (step.command?.spec.tool === 'mcp_call') return '本机 MCP · ' + step.command.spec.mcp?.name;
  if (process?.executable) {
    return [process.executable, ...(process.args ?? []).map((arg) => /^[\w./-]+$/u.test(arg) ? arg : JSON.stringify(arg))].join(' ');
  }
  const name = step.kind === 'network' ? ({ web_search: '搜索网页', web_fetch: '读取网页' } as Record<string, string>)[step.call?.name ?? '']
    : step.call?.name;
  return name ? labels[step.kind] + ' · ' + name : labels[step.kind];
}

export function LocalTurnProcess({ turn, records, bridge }: { turn: LocalTurn; records: LocalExecution[]; bridge: DesktopLocalBridge }) {
  const attempts = listAttempts(turn, records);
  const activeAttempt = [...attempts].reverse().find((attempt) => isActive(attemptState(attempt)));
  const current = activeAttempt ?? [...attempts].sort((a, b) => (finishOf(a) ?? '').localeCompare(finishOf(b) ?? '')).at(-1);
  const active = !!activeAttempt;
  const [chosenOpen, setChosenOpen] = useState<boolean>();
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    tick(Date.now());
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  if (!current) return null;
  const state = attemptState(current);
  const running = [...current.steps].reverse().find((step) => step.state === 'pending' && !step.command)
    ?? [...current.steps].reverse().find((step) => step.state === 'running' && !step.command?.process?.end);
  const count = attempts.reduce((total, attempt) => total + attempt.steps.length, 0);
  const open = chosenOpen ?? active;
  return <TurnProcessDisclosure label="执行过程" status={state} count={count}
    state={stateLabels[state]} elapsed={formatElapsed(elapsed(startOf(current), finishOf(current), active, now))}
    className="local-turn-process" open={open} onSummaryClick={(event) => {
      event.preventDefault();
      setChosenOpen(!open);
    }}>
    {running && <p className="turn-empty local-process-current">当前步骤 · {stepTitle(running)}</p>}
    {attempts.map((attempt, index) =>
      <AttemptDetails key={attempt.id} attempt={attempt} index={index} single={attempts.length === 1} now={now} bridge={bridge} />)}
  </TurnProcessDisclosure>;
}

function AttemptDetails({ attempt, index, single, now, bridge }: {
  attempt: Attempt; index: number; single: boolean; now: number; bridge: DesktopLocalBridge;
}) {
  const state = attemptState(attempt);
  const active = isActive(state);
  const [chosenOpen, setChosenOpen] = useState<boolean>();
  const open = single || (chosenOpen ?? active);
  return <details className="local-process-attempt" data-single={single} open={open}>
    <summary hidden={single} onClick={(event) => { event.preventDefault(); setChosenOpen(!open); }}>
      <strong>{attempt.model || attempt.steps.some(({ command }) => command) ? `尝试 ${index + 1}` : labels[attempt.steps[0].kind]}</strong>
      <span>{stateLabels[state]}</span><span>{attempt.steps.length} 步</span>
      <span className="turn-time">{formatElapsed(elapsed(startOf(attempt), finishOf(attempt), active, now))}</span>
      <ChevronDown className="disclosure-chevron" size={14} aria-hidden />
    </summary>
    {!single && attempt.model?.message && <p className="turn-empty">{attempt.model.message}</p>}
    <StepList steps={attempt.steps} now={now} bridge={bridge} />
  </details>;
}

function StepList({ steps, now, bridge }: { steps: LocalExecution[]; now: number; bridge: DesktopLocalBridge }) {
  return steps.length ? <ol className="turn-timeline" role="list">
    {steps.map((step) => <Step key={step.id} step={step} now={now} bridge={bridge} />)}
  </ol> : <p className="turn-empty">暂无步骤记录</p>;
}

function Step({ step, now, bridge }: { step: LocalExecution; now: number; bridge: DesktopLocalBridge }) {
  const command = step.command?.process;
  const approval = step.events.filter(({ approval }) => approval).at(-1)?.approval;
  const iconState = step.state;
  const Icon = step.kind === 'command' ? Terminal : step.kind === 'model' ? Brain : step.kind === 'network' ? Search
    : step.kind === 'mcp' || step.kind === 'skills' ? ListTree : File;
  const start = command?.startedAt ?? step.events.find(({ state }) => state === 'running')?.at ?? step.events[0]?.at;
  const finish = command?.finishedAt ?? step.events.at(-1)?.at;
  const ms = command?.durationMs ?? step.call?.durationMs ?? elapsed(start, finish, !command?.end && isActive(step.state), now);
  const target = (step.results[0]?.path ?? step.targets[0]?.path);
  return <li className="turn-stage local-process-step" data-state={iconState === 'failed' ? '失败' : iconState === 'running' ? '进行中' : iconState}>
    <span className="turn-stage-icon"><Icon size={15} aria-hidden /></span>
    <details className="turn-stage-content">
      <summary id={'local-step-' + step.id}>
        <strong className={command ? 'local-command-title' : undefined}>{stepTitle(step)}</strong>
        {target && !command && <span className="local-step-target">{target}{step.targets.length > 1 && ` 等 ${step.targets.length} 项`}</span>}
        <span className="local-step-state">{stepState(step)}</span>
        <span className="turn-time">{formatElapsed(ms)}</span>
        <ChevronDown className="disclosure-chevron" size={14} aria-hidden />
      </summary>
      <div className="local-step-details">
        {approval === 'requested' && step.state === 'pending' &&
          <button type="button" onClick={() => document.getElementById('local-approval-' + step.id)?.focus()}>定位审批卡片</button>}
        {approval === 'allow' && <p>审批已允许{!step.events.some(({ state }) => state === 'running') &&
          step.state !== 'succeeded' && step.state !== 'allowed' && step.results.every(({ effect }) => effect === 'unchanged' || effect === 'skipped') && ' · 操作未执行'}</p>}
        {command && <CommandDetail step={step} />}
        {step.targets.length > 0 && <ul className="local-process-targets">
          {step.targets.map(({ path, requested, effect }, index) => <li key={index}>{labels[effect as LocalExecution['kind']] ?? effect}
            <span className="local-path">{path}</span>{requested && <span className="local-path">请求路径 · {requested}</span>}</li>)}
        </ul>}
        {step.results.length > 0 && <ul className="local-process-results">
          {step.results.map(({ path, effect, message, completed, code }, index) => <li key={index}>
            <span className="local-path">{path}</span>
            <strong>{effectLabels[effect]}{completed != null ? `（${completed} 项）` : ''}</strong>
            {message && <span>{message}</span>}{code && <code>{code}</code>}
          </li>)}
        </ul>}
        {step.change && <div className="local-change">
          <p>修改前</p><pre tabIndex={0}>{step.change.before ?? ''}</pre>
          <p>修改后</p><pre tabIndex={0}>{step.change.after}</pre>
          {step.change.truncated && <p>文本片段已截断</p>}
        </div>}
        {step.call && <CallDetail call={step.call} />}
        {step.artifacts.map(({ name }, index) =>
          <ArtifactCard key={index} execution={step} index={index} name={name} bridge={bridge} />)}
        {!!step.events.length && <ol className="local-execution-events">
          {step.events.map(({ at, state, message, approval }, index) => <li key={index}>
            <time dateTime={at}>{new Date(at).toLocaleTimeString('zh-CN')}</time>{' '}
            {approval === 'allow' ? '审批通过' : stateLabels[state]}{message && ` · ${message}`}
          </li>)}
        </ol>}
      </div>
    </details>
  </li>;
}

function CommandDetail({ step }: { step: LocalExecution }) {
  const process = step.command?.process;
  if (!process) return null;
  const exit = process.startedAt && process.exitCode != null ? `退出码 ${process.exitCode}`
    : process.startedAt && process.signal != null ? `信号 ${process.signal}` : '';
  const end = process.end ? endLabels[process.end] : undefined;
  const truncated = !!(process.stdoutTruncated || process.stderrTruncated);
  const text = [stepTitle(step), process.cwd && '工作目录 ' + process.cwd, process.inputPath && '输入 ' + process.inputPath,
    process.isolatedCwd && '隔离执行目录 ' + process.isolatedCwd, process.diagnostic,
    [end, exit].filter(Boolean).join(' · '),
    process.stdout && 'stdout\n' + process.stdout, process.stderr && 'stderr\n' + process.stderr,
    truncated && '输出已截断（每路最多保留 64 KiB）'].filter(Boolean).join('\n');
  return <>
    {process.cwd && <p className="local-path">工作目录 · {process.cwd}</p>}
    {process.isolatedCwd && <p className="local-path">隔离执行目录 · {process.isolatedCwd}</p>}
    {process.diagnostic && <p>{process.diagnostic}</p>}
    {process.inputPath && <p className="local-path">输入 · {process.inputPath}</p>}
    {step.command?.processFromAttemptId && <p>沿用上次尝试的命令和输出。</p>}
    {!process.startedAt && <p>{end ? '进程未启动' : '尚未收到进程启动事件'}</p>}
    {exit && <p>{exit}</p>}
    <div className="local-command-output">
      <p>stdout</p><pre tabIndex={0} aria-label="标准输出">{process.stdout || '暂无输出'}</pre>
      <p>stderr</p><pre tabIndex={0} aria-label="标准错误">{process.stderr || '暂无输出'}</pre>
    </div>
    {truncated && <p>输出已截断，每路最多保留 64 KiB。</p>}
    <CopyDetails text={text} />
  </>;
}

function focusStep(id: string) {
  const summary = document.getElementById('local-step-' + id);
  if (!summary || !(summary.parentElement instanceof HTMLDetailsElement)) return;
  const details = summary.parentElement;
  const attempt = details.closest<HTMLDetailsElement>('.local-process-attempt');
  if (attempt && !attempt.open) attempt.querySelector('summary')?.click();
  details.open = true;
  summary.focus();
}

function CallDetail({ call }: { call: NonNullable<LocalExecution['call']> }) {
  const originalStep = call.reused && call.executionId;
  return <>
    {call.code && <p><code>{call.code}</code></p>}
    {call.usage && (call.usage.inputTokens !== undefined || call.usage.outputTokens !== undefined) &&
      <p>Token 用量{call.usage.inputTokens !== undefined && ` · 输入 ${call.usage.inputTokens}`}
        {call.usage.outputTokens !== undefined && ` · 输出 ${call.usage.outputTokens}`}</p>}
    {originalStep &&
      <button type="button" onClick={() => focusStep(originalStep)}>查看原步骤</button>}
    {!!call.references?.length && <><p>提交给模型的资料</p>
      <ul className="local-process-targets">{call.references.map(({ name, executionId, clipped }, index) => <li key={index}>
        {executionId ? <button type="button" className="local-reference" onClick={() => focusStep(executionId)}>{name}</button> : name}{clipped && ' · 片段已截取'}
      </li>)}</ul></>}
    {!!call.sources?.length && <><p>网页来源</p><ul className="turn-sources">
      {call.sources.map(({ title, url }, index) => {
        const href = url.includes('[已脱敏]') ? undefined : safeExternalLink(url);
        return <li key={index}>{href ? <a href={href} target="_blank" rel="noopener noreferrer">{title || url}</a> : title || url}</li>;
      })}
    </ul></>}
    {call.result && <><p>结果</p><pre tabIndex={0} aria-label="工具结果">{call.result}</pre>
      {call.resultTruncated && <p>结果已截断。</p>}
      <CopyDetails text={call.result + (call.resultTruncated ? '\n结果已截断。' : '')} /></>}
  </>;
}

function CopyDetails({ text }: { text: string }) {
  const [notice, setNotice] = useState('');
  return <div className="local-file-buttons">
    <button type="button" onClick={async () => {
      try {
        await navigator.clipboard.writeText(text);
        setNotice('已复制');
      } catch { setNotice('无法复制，可选中文本手动复制。'); }
    }}>复制详情</button>
    {notice && <span role="status">{notice}</span>}
  </div>;
}
