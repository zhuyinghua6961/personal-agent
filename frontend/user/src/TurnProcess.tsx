import { mcpError } from './MCP';
import { cacheUsageLabel } from './ContextUsage';
import { useEffect, useState, type MouseEventHandler, type ReactNode } from 'react';
import { AlignLeft, BookOpen, Brain, ChevronDown, Clock3, FileScan, Globe, ListTree, Search } from 'lucide-react';
import type { Message, TurnStep, WebSource } from './conversations';
import { safeExternalLink } from './links';
import { browserFailureInfo, webSourceCaptureLabel } from './webSourceFormat';

const styles = {
  retry: ['重试', '正在重试…', Clock3],
  queue: ['排队', '排队中…', Clock3],
  skill: ['运行技能', '正在运行技能…', ListTree],
  harness: ['准备资料', '正在准备资料…', ListTree],
  intent: ['识别请求', '正在识别请求…', ListTree],
  vision: ['图片理解', '正在理解图片…', FileScan],
  mcp_tool: ['MCP 工具', '正在调用 MCP 工具…', ListTree],
  mcp_confirmation: ['MCP 调用确认', '等待确认…', ListTree],
  tool: ['运行工具', '正在运行工具…', ListTree],
  ocr: ['OCR', '正在识别图片或文档…', FileScan],
  document: ['读取附件', '正在读取附件…', FileScan],
  web_search: ['搜索网页', '正在搜索网页…', Search],
  web_fetch: ['读取网页', '正在读取网页…', BookOpen],
  web_browser: ['浏览器读取', '正在浏览器读取…', Globe],
  web_evidence: ['采用网页资料', '正在整理网页资料…', BookOpen],
  compression: ['压缩对话历史', '正在压缩对话历史…', AlignLeft],
  reasoning: ['思考', '思考中…', Brain],
  model: ['启动回答模型', '等待模型响应…', Brain],
  answer: ['撰写回答', '正在回答', AlignLeft],
  fallback: ['切换备用模型', '正在切换备用模型…', ListTree],
} as const;

export function builtinFailure(code: string) {
  const messages: Record<string, string> = {
    BUILTIN_KEY_REQUIRED: '平台尚未配置 DeepSeek API Key',
    BUILTIN_CREDENTIAL_UNAVAILABLE: '暂时无法读取平台的 DeepSeek 密钥',
    BUILTIN_AUTH_FAILED: '平台的 DeepSeek 密钥验证失败',
    BUILTIN_INSUFFICIENT_BALANCE: 'DeepSeek 账户余额不足',
    BUILTIN_RATE_LIMITED: 'DeepSeek 请求限流，请稍后重试',
    BUILTIN_TIMEOUT: 'DeepSeek 调用超时',
    BUILTIN_URL_INVALID: '请输入公开可访问的 HTTP(S) 链接',
    BUILTIN_FETCH_FAILED: 'DeepSeek 无法读取该网页',
    BUILTIN_EMPTY_PAGE: '网页仅返回标题，正文不可用',
    BUILTIN_CONTEXT_LIMIT: '当前模型没有足够的上下文空间接收网页资料',
    OCR_OUTPUT_TRUNCATED: '识别结果不完整，已保留可用文字',
  };
  return messages[code] ?? 'DeepSeek 服务暂时不可用';
}

const number = new Intl.NumberFormat('zh-CN');
const seconds = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
export const turnDuration = (ms: number) => ms < 1000 ? number.format(Math.max(0, ms)) + ' 毫秒' : seconds.format(ms / 1000) + ' 秒';
const stepStyle = (step: TurnStep) => styles[step.kind as keyof typeof styles] ?? ['处理请求', '正在处理…', ListTree] as const;

const toolLabels: Record<string, string> = {
  calculator: '计算器', current_time: '当前时间', date_add: '日期加减', date_diff: '日期差值',
  timezone_convert: '时区换算', table_read: '读取表格', table_filter: '筛选表格',
  table_group: '分组汇总', table_reconcile: '表格对账',
};

function Step({ step, now, openSource, openMCP, retryMCP }: { step: TurnStep; now: number; openSource: (source: WebSource, trigger: HTMLButtonElement) => void; openMCP?: (connectionId?: string) => void; retryMCP?: () => void }) {
  const [defaultLabel, , Icon] = stepStyle(step);
  const { status, activity, errorCode } = step;
  const mcp = activity?.mcp;
  const label = mcp?.name && mcp.tool ? mcp.name + ' · ' + mcp.tool : toolLabels[activity?.tool ?? ''] ?? activity?.skillStage ?? defaultLabel;
  const state = mcp?.confirmation ? { pending: '已发起', allowed: '已允许', skipped: '已跳过' }[mcp.confirmation] : errorCode === 'TURN_CANCELLED' ? '已取消' : status === 'running' ? '进行中' : status === 'completed' ? '已完成' : '失败';
  const elapsed = step.durationMs ?? (status === 'running' ? Math.max(0, now - Date.parse(step.startedAt)) : undefined);
  const count = step.kind === 'web_search' && activity?.returnedCount != null ? '返回 ' + number.format(activity.returnedCount) + ' 条'
    : (step.kind === 'web_fetch' || step.kind === 'web_browser') && activity?.result === 'ok' ? '已读取正文'
    : activity?.usedCount != null ? number.format(activity.usedCount) + ' 条提交给回答模型' : '';
  const failure = errorCode?.startsWith('MCP_') ? mcpError(errorCode)
    : errorCode?.startsWith('BROWSER_') ? (browserFailureInfo(errorCode)?.message ?? '内置浏览器未能读取该网页')
    : errorCode?.startsWith('BUILTIN_') || errorCode === 'OCR_OUTPUT_TRUNCATED' ? builtinFailure(errorCode)
    : errorCode === 'CONTEXT_SUMMARY_FALLBACK' ? '压缩未完成，继续使用可用的摘要和近期轮次'
    : errorCode === 'TABLE_VERIFY_FAILED' ? '表格数据核验或公式校验未通过，已阻断输出'
    : errorCode === 'TABLE_WORKER_UNAVAILABLE' ? '表格转换沙箱服务暂时不可用'
    : errorCode === 'TABLE_DRY_RUN_FAILED' ? '映射试算未通过预校验，请调整规则后重试'
    : errorCode === 'TABLE_MAPPING_INVALID' ? '未能生成有效字段映射方案' : '';
  return <li className="turn-stage" data-state={state}>
    <span className="turn-stage-icon"><Icon size={15} aria-hidden="true" /></span>
    <div className="turn-stage-content">
      <div className="turn-stage-line"><strong>{activity?.retryOf ? label + "重试" : label}</strong><span>{state}</span>{count && <span>{count}</span>}
        {elapsed != null && <span className="turn-time">{turnDuration(elapsed)}</span>}
      </div>
      {failure && <p>{failure}</p>}
      {mcp?.mode && <p>{mcp.mode === 'auto' ? '自动匹配' : '手动选择'}{mcp.resultCount != null ? ' · 返回 ' + mcp.resultCount + ' 条' : ''}</p>}
      {mcp?.retryAt && Date.parse(mcp.retryAt) > now && <p>可于 {new Date(mcp.retryAt).toLocaleTimeString('zh-CN')} 后重试</p>}
      {openMCP && ['MCP_AUTH_FAILED', 'MCP_TOOL_CHANGED', 'MCP_CONNECTION_REQUIRED'].includes(errorCode ?? '') && <p>
        <button type="button" onClick={() => openMCP(mcp?.connectionId)}>{errorCode === 'MCP_AUTH_FAILED' ? '更新凭证' : '管理连接'}</button>
      </p>}
      {retryMCP && errorCode?.startsWith('MCP_') && <p><button type="button"
        disabled={!!mcp?.retryAt && Date.parse(mcp.retryAt) > now} onClick={retryMCP}>重新查询</button></p>}
      {activity?.sourceRange && <p>{activity.sourceRange}</p>}
      {activity?.visualModel && <p>{activity.visualModel}</p>}
      {activity?.resultSummary && <p>{activity.resultSummary}</p>}
      {step.kind === 'reasoning' && step.summary && <p className="turn-stage-reasoning">{step.summary}</p>}
      {activity?.beforeTokens != null && activity.afterTokens != null &&
        <p>估算 {number.format(activity.beforeTokens)} → {number.format(activity.afterTokens)} token</p>}
      {!!activity?.sources?.length && <ul className="turn-sources" aria-label="网页资料">
        {activity.sources.map((source) => {
          const href = safeExternalLink(source.url);
          return <li key={source.snapshotId ?? source.url}>
            {source.snapshotId ? <button className="web-source-trigger" type="button" aria-haspopup="dialog"
              onClick={(event) => openSource(source, event.currentTarget)}>{source.title || source.url}</button>
              : href ? <a href={href} target="_blank" rel="noopener noreferrer">{source.title || source.url}</a> : <span>{source.title}</span>}
            {(source.kind || source.captureMethod) && <small>{webSourceCaptureLabel(source)}{source.clipped && '，抓取时已截断'}{source.excerpted && '，采用选段'}{source.fetchedAt && step.kind === 'web_evidence' && <>，<time dateTime={source.fetchedAt}>{new Date(source.fetchedAt).toLocaleString('zh-CN')}</time></>}</small>}
          </li>;
        })}
      </ul>}
    </div>
  </li>;
}

export function TurnProcessDisclosure({ label, state, status, elapsed, count, open, onSummaryClick, children, className = '' }: {
  label: string; state: string; status?: string; elapsed?: string; count?: number; open: boolean;
  onSummaryClick?: MouseEventHandler<HTMLElement>; children: ReactNode; className?: string;
}) {
  return <details className={`turn-process ${className}`} data-state={status} open={open}>
    <summary onClick={onSummaryClick}>
      <ListTree size={16} aria-hidden="true" /><span>{label}</span>
      <span className="turn-overview message-status" data-status={status} role="status">{state}</span>
      {count !== undefined && <span className="turn-time">{count} 步</span>}
      {elapsed && <span className="turn-time">{elapsed}</span>}
      <ChevronDown className="disclosure-chevron" size={15} aria-hidden="true" />
    </summary>
    {children}
  </details>;
}

export function TurnProcess({ message, openSource, openMCP, retryMCP }: { message: Message; openSource: (source: WebSource, trigger: HTMLButtonElement) => void; openMCP?: (connectionId?: string) => void; retryMCP?: () => void }) {
  const { status, steps = [], error, web, skill } = message;
  const active = status === 'queued' || status === 'generating';
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!active && !steps.some((step) => Date.parse(step.activity?.mcp?.retryAt ?? "") > Date.now())) return;
    tick(Date.now());
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, steps]);
  const running = [...steps].reverse().find((step) => step.status === 'running');
  const completedState = message.clarification ? '待补充信息' : skill?.status === 'needs_input' ? '待补充资料' : skill?.status === 'partial' ? '部分完成' : '已完成';
  const state = status === 'queued' ? '排队中…' : status === 'completed' ? completedState
    : error?.code === 'TURN_CANCELLED' ? '已取消' : status === 'failed' ? '生成失败'
    : message.content ? '正在回答' : running ? stepStyle(running)[1] : '准备回答…';
  const start = Date.parse(steps[0]?.startedAt ?? message.queuedAt ?? '');
  const finish = active ? now : Math.max(...steps.map(({ finishedAt }) => finishedAt ? Date.parse(finishedAt) : 0));
  const elapsed = Number.isFinite(start) && Number.isFinite(finish) ? turnDuration(Math.round(Math.max(0, finish - start))) : '';
  const legacySources = !steps.some(({ kind }) => kind === 'web_evidence') ? web?.sources : undefined;

  return <TurnProcessDisclosure label={skill?.name ?? '执行过程'} status={status} state={state} elapsed={elapsed} open={active}>
    {skill?.status === 'partial' && <p className="turn-empty">已完成可用资料的分析，部分范围待补充。</p>}
    {skill?.coverage?.segmentsPlanned ? <p className="turn-empty">已读取 {skill.coverage.segmentsRead ?? 0} / {skill.coverage.segmentsPlanned} 个资料片段</p> : null}
    {message.contextBudget?.submitted && !active && <p className="turn-empty turn-cache-usage">本轮缓存命中 {cacheUsageLabel(message.contextBudget)}</p>}
    {steps.length ? <ol className="turn-timeline" role="list">{steps.map((step) => <Step key={step.id} step={step} now={now} openSource={openSource} openMCP={openMCP} retryMCP={retryMCP} />)}</ol> :
      <p className="turn-empty">{active ? '开始处理后将在这里显示步骤。' : '暂无执行记录'}</p>}
    {web?.errorCode && <p className="turn-empty">{builtinFailure(web.errorCode)}</p>}
    {!!legacySources?.length && <ul className="turn-sources turn-legacy-sources" aria-label="来源">
      {legacySources.map(({ url, title }) => {
        const href = safeExternalLink(url);
        return href && <li key={href}><a href={href} target="_blank" rel="noopener noreferrer">{title || url}</a></li>;
      })}
    </ul>}
  </TurnProcessDisclosure>;
}
