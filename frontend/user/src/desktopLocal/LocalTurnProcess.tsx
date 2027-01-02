import { useEffect, useState } from 'react';
import {
  Atom, ChevronDown, ExternalLink, FilePenLine, FileText, FolderOpen, Globe, Plug, Search, Sparkles, Terminal, Trash2, Wrench,
} from 'lucide-react';
import { AnswerMarkdown } from '../AnswerMarkdown';
import type { WebSource } from '../conversations';
import { safeExternalLink } from '../links';
import { builtinFailure } from '../TurnProcess';
import {
  browserFailureInfo, formatWebSourceHost, isPlainPrimaryClick, isRedundantWebResultCount,
  primaryExternalModifierLabel, stripSnapshotFragment, webSourceCaptureLabel,
} from '../webSourceFormat';
import { ArtifactCard } from './LocalTurnFiles';
import {
  attemptFinish, attemptStart, commandEndLabel, describeTraceStep, executionKindLabel, executionStateLabel,
  formatTraceDuration, isReasoningStep, isTraceActiveState, listTraceAttempts, stepBadge, stepHasDetails,
  traceAttemptState, traceHeaderText, type StepVisualKind, type TraceAttempt, type TraceSegment,
} from './localTraceModel';
import type { DesktopLocalBridge, LocalExecution, LocalTurn } from './contract';

type OpenWebSource = (source: WebSource, trigger: HTMLButtonElement) => void;
type OpenUrlInBrowser = (url: string, source?: WebSource) => void;

const effectLabels = {
  unchanged: '目标未改变', read: '已读取', written: '已写入', deleted: '已删除',
  skipped: '已跳过', partial: '部分完成', unknown: '结果待核对',
};
const number = new Intl.NumberFormat('zh-CN');

function elapsedMs(start: string | undefined, end: string | undefined, active: boolean, now: number) {
  const begin = Date.parse(start ?? '');
  const finish = active ? now : Date.parse(end ?? '');
  return Number.isFinite(begin) && Number.isFinite(finish) ? Math.max(0, finish - begin) : undefined;
}

function StepIcon({ kind }: { kind: StepVisualKind }) {
  switch (kind) {
    case 'reasoning': return <Atom size={14} aria-hidden="true" />;
    case 'command': return <Terminal size={14} aria-hidden="true" />;
    case 'list': return <FolderOpen size={14} aria-hidden="true" />;
    case 'search': return <Search size={14} aria-hidden="true" />;
    case 'read': return <FileText size={14} aria-hidden="true" />;
    case 'write': return <FilePenLine size={14} aria-hidden="true" />;
    case 'delete': return <Trash2 size={14} aria-hidden="true" />;
    case 'network': return <Globe size={14} aria-hidden="true" />;
    case 'skills':
    case 'fallback': return <Sparkles size={14} aria-hidden="true" />;
    case 'mcp': return <Plug size={14} aria-hidden="true" />;
    case 'tool': return <Wrench size={14} aria-hidden="true" />;
    case 'model': return <Atom size={14} aria-hidden="true" />;
  }
}

export function LocalTurnProcess({ turn, records, bridge, openWebSource, openUrlInBrowser }: {
  turn: LocalTurn;
  records: LocalExecution[];
  bridge: DesktopLocalBridge;
  openWebSource?: OpenWebSource;
  openUrlInBrowser?: OpenUrlInBrowser;
}) {
  const attempts = listTraceAttempts(turn, records);
  const activeAttempt = [...attempts].reverse().find((attempt) => isTraceActiveState(traceAttemptState(attempt)));
  const current = activeAttempt ?? [...attempts].sort((a, b) => (attemptFinish(a) ?? '').localeCompare(attemptFinish(b) ?? '')).at(-1);
  const active = Boolean(activeAttempt);
  const [chosenOpen, setChosenOpen] = useState<boolean>();
  const [now, tick] = useState(Date.now);

  useEffect(() => {
    if (!active) return;
    tick(Date.now());
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  if (!current) return null;

  const state = traceAttemptState(current);
  const activeToolSteps = current.visibleSteps.filter((step) =>
    !isReasoningStep(step) && (step.state === 'running' || step.state === 'started') && !step.command?.process?.end);
  const runningStep = [...current.visibleSteps].reverse().find((step) => step.state === 'pending' && !step.command)
    ?? [...current.visibleSteps].reverse().find((step) => step.state === 'running' && !step.command?.process?.end)
    ?? activeToolSteps.at(-1);
  const visibleCount = attempts.reduce((sum, attempt) => sum + attempt.visibleSteps.length, 0);
  const totalUsage = combineUsage(attempts);
  const elapsedText = formatTraceDuration(elapsedMs(attemptStart(current), attemptFinish(current), active, now));
  const headerText = traceHeaderText(state, elapsedText, runningStep, turn.workspacePath, activeToolSteps);

  if (visibleCount === 0 && !totalUsage) {
    if (!active) return null;
    return <div className="local-trace-live" data-state={state} role="status">
      <Atom size={14} className="local-trace-spin" aria-hidden="true" />
      <span>{headerText}</span>
    </div>;
  }

  const open = chosenOpen ?? active;

  return <details className="local-trace" data-state={state} open={open}>
    <summary className="local-trace-summary" onClick={(event) => {
      event.preventDefault();
      setChosenOpen(!open);
    }}>
      <span>{headerText}</span>
      <ChevronDown className="local-trace-chevron" size={14} aria-hidden="true" />
    </summary>
    <div className="local-trace-body">
      {attempts.length === 1
        ? <SegmentList segments={attempts[0].segments} workspacePath={turn.workspacePath} now={now} bridge={bridge} openWebSource={openWebSource} openUrlInBrowser={openUrlInBrowser} />
        : attempts.map((attempt, index) => (
          <AttemptGroup key={attempt.id} attempt={attempt} index={index} defaultOpen={attempt.id === current.id}
            workspacePath={turn.workspacePath} now={now} bridge={bridge} openWebSource={openWebSource} openUrlInBrowser={openUrlInBrowser} />
        ))}
      {totalUsage && <p className="local-trace-usage">
        Token 用量
        {totalUsage.inputTokens !== undefined && ` · 输入 ${number.format(totalUsage.inputTokens)}`}
        {totalUsage.outputTokens !== undefined && ` · 输出 ${number.format(totalUsage.outputTokens)}`}
      </p>}
    </div>
  </details>;
}

function combineUsage(attempts: TraceAttempt[]) {
  let input = 0;
  let output = 0;
  let hasInput = false;
  let hasOutput = false;
  for (const attempt of attempts) {
    if (!attempt.usage) continue;
    if (attempt.usage.inputTokens !== undefined) { input += attempt.usage.inputTokens; hasInput = true; }
    if (attempt.usage.outputTokens !== undefined) { output += attempt.usage.outputTokens; hasOutput = true; }
  }
  if (!hasInput && !hasOutput) return undefined;
  return { ...(hasInput && { inputTokens: input }), ...(hasOutput && { outputTokens: output }) };
}

function AttemptGroup({ attempt, index, defaultOpen, workspacePath, now, bridge, openWebSource, openUrlInBrowser }: {
  attempt: TraceAttempt; index: number; defaultOpen: boolean; workspacePath: string | null; now: number; bridge: DesktopLocalBridge; openWebSource?: OpenWebSource; openUrlInBrowser?: OpenUrlInBrowser;
}) {
  const state = traceAttemptState(attempt);
  const active = isTraceActiveState(state);
  const elapsedText = formatTraceDuration(elapsedMs(attemptStart(attempt), attemptFinish(attempt), active, now));
  const subtitle = state !== 'succeeded' ? executionStateLabel[state] : undefined;
  return <details className="local-trace-group" open={defaultOpen || active}>
    <summary className="local-trace-group-summary">
      <ChevronDown className="local-trace-chevron" size={13} aria-hidden="true" />
      <span>尝试 {index + 1}</span>
      {subtitle && <span className="local-trace-group-meta">· {subtitle}</span>}
      {elapsedText && <span className="local-trace-group-meta">· {elapsedText}</span>}
    </summary>
    <div className="local-trace-group-body">
      {attempt.model?.message && <p className="local-trace-attempt-note">{attempt.model.message}</p>}
      <SegmentList segments={attempt.segments} workspacePath={workspacePath} now={now} bridge={bridge} openWebSource={openWebSource} openUrlInBrowser={openUrlInBrowser} nested />
    </div>
  </details>;
}

function SegmentList({ segments, workspacePath, now, bridge, openWebSource, openUrlInBrowser, nested = false }: {
  segments: TraceSegment[]; workspacePath: string | null; now: number; bridge: DesktopLocalBridge; openWebSource?: OpenWebSource; openUrlInBrowser?: OpenUrlInBrowser; nested?: boolean;
}) {
  return <>
    {segments.map((segment, index) => {
      if (segment.kind === 'commentary') {
        return <div key={segment.step.id} className="local-trace-commentary">
          <AnswerMarkdown content={segment.text} externalOnly openInAppBrowser={openUrlInBrowser} />
        </div>;
      }
      const list = <ol className="local-trace-list" role="list">
        {segment.steps.map((step) => (
          <TraceStepRow key={step.id} step={step} workspacePath={workspacePath} now={now} bridge={bridge} openWebSource={openWebSource} openUrlInBrowser={openUrlInBrowser} />
        ))}
      </ol>;
      if (!segment.collapsible || nested) return <div key={`seg-${index}`} className="local-trace-flat-block">{list}</div>;
      return <details key={segment.batchId ?? `seg-${index}`} className={segment.parallel ? 'local-trace-group is-parallel' : 'local-trace-group'} open>
        <summary className="local-trace-group-summary">
          <ChevronDown className="local-trace-chevron" size={13} aria-hidden="true" />
          <span>{segment.title}</span>
        </summary>
        {list}
      </details>;
    })}
  </>;
}

function TraceStepRow({ step, workspacePath, now, bridge, openWebSource, openUrlInBrowser }: {
  step: LocalExecution; workspacePath: string | null; now: number; bridge: DesktopLocalBridge; openWebSource?: OpenWebSource; openUrlInBrowser?: OpenUrlInBrowser;
}) {
  const { visualKind, action, summary, monoSummary } = describeTraceStep(step, workspacePath);
  const badge = stepBadge(step);
  const command = step.command?.process;
  const approval = step.events.filter(({ approval }) => approval).at(-1)?.approval;
  const start = command?.startedAt ?? step.events.find(({ state }) => state === 'running')?.at ?? step.events[0]?.at;
  const finish = command?.finishedAt ?? step.events.at(-1)?.at;
  const ms = command?.durationMs ?? step.call?.durationMs ?? elapsedMs(start, finish, !command?.end && isTraceActiveState(step.state), now);
  const durationText = formatTraceDuration(ms);
  const reasoning = isReasoningStep(step);
  const reasoningFull = reasoning ? (step.call?.result ?? step.call?.summary ?? '') : '';
  const expandable = stepHasDetails(step);

  const rowContent = <>
    <span className={badge?.tone === 'active' ? 'local-trace-icon is-active' : 'local-trace-icon'} aria-hidden="true">
      <StepIcon kind={visualKind} />
    </span>
    <span className="local-trace-action">{action}</span>
    {summary && <span className="local-trace-dot" aria-hidden="true">·</span>}
    {summary && <span className={monoSummary ? 'local-trace-summary-text is-mono' : 'local-trace-summary-text'}>{summary}</span>}
    {badge && <span className="local-trace-badge" data-tone={badge.tone}>{badge.label}</span>}
  </>;

  if (!expandable) {
    return <li className="local-trace-item">
      <div id={'local-step-' + step.id} className="local-trace-row is-static" data-tone={badge?.tone}>{rowContent}</div>
    </li>;
  }

  return <li className="local-trace-item">
    <details className="local-trace-step" data-tone={badge?.tone}>
      <summary id={'local-step-' + step.id} className="local-trace-row">{rowContent}</summary>
      <div className="local-trace-detail">
        {(durationText || badge) && <p className="local-trace-meta">
          {badge ? badge.label : '已完成'}
          {durationText && ` · 用时 ${durationText}`}
        </p>}
        {approval === 'requested' && step.state === 'pending' && <p>
          <button type="button" onClick={() => document.getElementById('local-approval-' + step.id)?.focus()}>定位审批卡片</button>
        </p>}
        {approval === 'allow' && <p>审批已允许{!step.events.some(({ state }) => state === 'running') &&
          step.state !== 'succeeded' && step.state !== 'allowed' && step.results.every(({ effect }) => effect === 'unchanged' || effect === 'skipped') && ' · 操作未执行'}</p>}
        {reasoning && reasoningFull && <p className="local-trace-reasoning">{reasoningFull}</p>}
        {command && <CommandDetail step={step} />}
        {step.targets.length > 0 && <ul className="local-process-targets">
          {step.targets.map(({ path, requested, effect }, index) => <li key={index}>
            {executionKindLabel[effect as LocalExecution['kind']] ?? effect}
            <span className="local-path">{path}</span>
            {requested && <span className="local-path">请求路径 · {requested}</span>}
          </li>)}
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
        {!reasoning && step.call && <CallDetail call={step.call} openWebSource={openWebSource} openUrlInBrowser={openUrlInBrowser} />}
        {step.artifacts.map(({ name }, index) =>
          <ArtifactCard key={index} execution={step} index={index} name={name} bridge={bridge} />)}
        {step.events.some(({ approval: evApproval, message }) => Boolean(evApproval || message)) && <ol className="local-execution-events">
          {step.events.map(({ at, state: evState, message, approval: evApproval }, index) => <li key={index}>
            <time dateTime={at}>{new Date(at).toLocaleTimeString('zh-CN')}</time>{' '}
            {evApproval === 'allow' ? '审批通过' : executionStateLabel[evState]}{message && ` · ${message}`}
          </li>)}
        </ol>}
      </div>
    </details>
  </li>;
}

function CommandDetail({ step }: { step: LocalExecution }) {
  const process = step.command?.process;
  if (!process) return null;
  const spec = step.command?.spec;
  const exit = process.startedAt && process.exitCode != null ? `退出码 ${process.exitCode}`
    : process.startedAt && process.signal != null ? `信号 ${process.signal}` : '';
  const end = process.end ? commandEndLabel[process.end] : undefined;
  const truncated = Boolean(process.stdoutTruncated || process.stderrTruncated);
  const outputLimitLabel = spec?.tool === 'bash_readonly' ? '256 KiB' : '64 KiB';
  const commandLine = spec?.tool === 'bash_readonly' && spec.command
    ? spec.command
    : process.executable
      ? [process.executable, ...(process.args ?? []).map((arg) => /^[\w./-]+$/u.test(arg) ? arg : JSON.stringify(arg))].join(' ')
      : '';
  const text = [spec?.label, commandLine, process.cwd && '工作目录 ' + process.cwd, process.inputPath && '输入 ' + process.inputPath,
    process.isolatedCwd && '隔离执行目录 ' + process.isolatedCwd, process.diagnostic,
    [end, exit].filter(Boolean).join(' · '),
    process.stdout && 'stdout\n' + process.stdout, process.stderr && 'stderr\n' + process.stderr,
    truncated && `输出已截断（每路最多保留 ${outputLimitLabel}）`].filter(Boolean).join('\n');
  return <>
    {spec?.label && <p>{spec.label}</p>}
    {commandLine && <p className="local-path local-command-title">{commandLine}</p>}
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
    {truncated && <p>输出已截断，每路最多保留 {outputLimitLabel}。</p>}
    <CopyDetails text={text} />
  </>;
}

function focusStep(id: string) {
  const summary = document.getElementById('local-step-' + id);
  if (!summary) return;
  let ancestor = summary.parentElement;
  while (ancestor) {
    if (ancestor instanceof HTMLDetailsElement && !ancestor.open) {
      if (ancestor.classList.contains('local-trace')) ancestor.querySelector<HTMLElement>(':scope > summary')?.click();
      else ancestor.open = true;
    }
    ancestor = ancestor.parentElement;
  }
  summary.focus();
}

function CallDetail({ call, openWebSource, openUrlInBrowser }: {
  call: NonNullable<LocalExecution['call']>;
  openWebSource?: OpenWebSource;
  openUrlInBrowser?: OpenUrlInBrowser;
}) {
  const originalStep = call.reused && call.executionId;
  const browserFailure = browserFailureInfo(call.code);
  const builtinMessage = !browserFailure && call.code && (call.code.startsWith('BUILTIN_') || call.code === 'OCR_OUTPUT_TRUNCATED')
    ? builtinFailure(call.code) : undefined;
  const failureMessage = browserFailure?.message ?? builtinMessage;
  const failureHint = browserFailure?.hint;
  const targetUrl = call.stage === 'web_browser' && !call.sources?.length && call.summary && /^https?:/iu.test(call.summary)
    ? call.summary : undefined;
  const targetHref = targetUrl && call.code !== 'BROWSER_URL_BLOCKED' && call.code !== 'BROWSER_NOT_ALLOWED'
    ? stripSnapshotFragment(safeExternalLink(targetUrl)) : '';
  const showResult = Boolean(call.result && !isRedundantWebResultCount(call.stage, call.result));
  const mod = primaryExternalModifierLabel();

  return <>
    {failureMessage ? (
      <div className="local-trace-failure">
        <p className="local-trace-failure-msg">{failureMessage}</p>
        {failureHint && <p className="local-trace-failure-hint">{failureHint}</p>}
        {call.code && <p className="local-trace-failure-code"><code>{call.code}</code></p>}
      </div>
    ) : call.code ? <p><code>{call.code}</code></p> : null}
    {targetUrl && (
      <div className="local-trace-target-url">
        <span className="local-path">{targetUrl}</span>
        {targetHref && (
          <span className="local-trace-target-actions">
            {openUrlInBrowser && (
              <a
                className="local-trace-external"
                href={targetHref}
                target="_blank"
                rel="noopener noreferrer"
                title={`点击在侧栏打开，${mod}+点击在系统浏览器打开`}
                onClick={(event) => {
                  if (!isPlainPrimaryClick(event)) return;
                  event.preventDefault();
                  openUrlInBrowser(targetHref);
                }}
              >
                在侧栏浏览器中打开
              </a>
            )}
            <a className="local-trace-external" href={targetHref} target="_blank" rel="noopener noreferrer">
              {openUrlInBrowser ? '系统浏览器' : '在系统浏览器中打开'} <ExternalLink size={12} aria-hidden="true" />
            </a>
          </span>
        )}
      </div>
    )}
    {call.usage && (call.usage.inputTokens !== undefined || call.usage.outputTokens !== undefined) &&
      <p>Token 用量{call.usage.inputTokens !== undefined && ` · 输入 ${number.format(call.usage.inputTokens)}`}
        {call.usage.outputTokens !== undefined && ` · 输出 ${number.format(call.usage.outputTokens)}`}</p>}
    {originalStep &&
      <button type="button" onClick={() => focusStep(originalStep)}>查看原步骤</button>}
    {!!call.references?.length && <><p>提交给模型的资料</p>
      <ul className="local-process-targets">{call.references.map(({ name, executionId, clipped }, index) => <li key={index}>
        {executionId ? <button type="button" className="local-reference" onClick={() => focusStep(executionId)}>{name}</button> : name}{clipped && ' · 片段已截取'}
      </li>)}</ul></>}
    {!!call.sources?.length && <><p>网页来源</p><ul className="turn-sources">
      {call.sources.map((source, index) => {
        const { title, url, snapshotId, kind, clipped, excerpted, fetchedAt, captureMethod } = source;
        const host = formatWebSourceHost(url);
        const href = url.includes('[已脱敏]') ? '' : stripSnapshotFragment(safeExternalLink(url));
        const showInlineSnapshot = Boolean(openUrlInBrowser && href && snapshotId && openWebSource);
        const meta = (kind || captureMethod || host || clipped || excerpted || fetchedAt || showInlineSnapshot) ? (
          <small className="local-source-meta">
            <span>{webSourceCaptureLabel(source)}</span>
            {host && <span>· {host}</span>}
            {clipped && <span>· 抓取时已截断</span>}
            {excerpted && <span>· 采用选段</span>}
            {fetchedAt && <> · <time dateTime={fetchedAt}>{new Date(fetchedAt).toLocaleString('zh-CN')}</time></>}
            {showInlineSnapshot && openWebSource && (
              <button
                type="button"
                className="local-trace-snapshot-btn"
                aria-haspopup="dialog"
                onClick={(event) => openWebSource(source, event.currentTarget)}
              >
                快照
              </button>
            )}
          </small>
        ) : null;
        if (openUrlInBrowser && href) return <li key={snapshotId ?? `${url}-${index}`}>
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            title={`点击在侧栏打开，${mod}+点击在系统浏览器打开`}
            onClick={(event) => {
              if (!isPlainPrimaryClick(event)) return;
              event.preventDefault();
              openUrlInBrowser(href, source);
            }}
          >
            {title || url}
          </a>
          {meta}
        </li>;
        if (snapshotId && openWebSource) return <li key={snapshotId}>
          <button type="button" className="web-source-trigger" aria-haspopup="dialog"
            onClick={(event) => openWebSource(source, event.currentTarget)}>{title || url}</button>
          {meta}
        </li>;
        return <li key={snapshotId ?? `${url}-${index}`}>
          {href ? <a href={href} target="_blank" rel="noopener noreferrer">{title || url}</a> : <span>{title || url}</span>}
          {meta}
        </li>;
      })}
    </ul></>}
    {showResult && call.result && <><p>结果</p><pre tabIndex={0} aria-label="工具结果">{call.result}</pre>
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
