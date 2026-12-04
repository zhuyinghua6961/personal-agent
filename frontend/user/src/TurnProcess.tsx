import type { Message, TurnStep } from './conversations';

const labels: Record<string, [string, string]> = {
  retry: ['准备回答', '重试'],
  queue: ['排队中', '排队'],
  harness: ['准备回答', '本轮编排'],
  intent: ['识别意图', '意图识别'],
  ocr: ['正在识别图片／文档', 'OCR'],
  document: ['正在识别图片／文档', '文档解析'],
  web_search: ['正在搜索网页', '网页搜索'],
  web_fetch: ['正在读取网页', '网页读取'],
  reasoning: ['思考中', '公开推理状态'],
  model: ['准备回答', '问答模型'],
  fallback: ['正在切换备用模型', '切换备用模型'],
};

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
    BUILTIN_EMPTY_PAGE: '网页没有可读取的正文',
    BUILTIN_CONTEXT_LIMIT: '当前模型没有足够的上下文空间接收网页资料',
    OCR_OUTPUT_TRUNCATED: '识别结果不完整，已保留可用文字',
  };
  return messages[code] ?? 'DeepSeek 服务暂时不可用';
}

function stepLabel(step: TurnStep) {
  return labels[step.kind]?.[1] ?? step.kind;
}

export function TurnProcess({ message }: { message: Message }) {
  const { status, content, steps = [] } = message;
  const active = status === 'queued' || status === 'generating';
  const latest = steps.at(-1);
  const ocrWarning = steps.find(({ stepKey, kind, providerId, status, errorCode }) => kind === 'ocr' &&
    providerId === 'builtin-deepseek' && status === 'failed' && (errorCode?.startsWith('BUILTIN_') || errorCode === 'OCR_OUTPUT_TRUNCATED') &&
    !steps.some((attempt) => stepKey && attempt.stepKey === stepKey + ':retry' && attempt.status === 'completed'));
  const running = [...steps].reverse().find((step) => step.status === 'running');
  const stage = status === 'queued' ? '排队中' : content ? '正在回答'
    : latest?.kind === 'fallback' ? labels.fallback[0]
    : latest?.status === 'failed' && (latest.kind === 'ocr' || latest.kind === 'intent') ? stepLabel(latest) + '失败'
    : (running && labels[running.kind]?.[0]) || '准备回答';

  return <div className="turn-process">
    {active && <div role="status" className="message-status" data-status={status}>{stage}</div>}
    {status === 'completed' && <div className="message-status" data-status={status}>已完成</div>}
    {status === 'failed' && <div className="message-status" data-status={status}>生成失败</div>}
    {ocrWarning?.errorCode && <p className="message-status">OCR · {builtinFailure(ocrWarning.errorCode)}</p>}
    {(!active || steps.length > 0) && <details>
      <summary>执行过程</summary>
      {steps.length ? <ol>{steps.map((step) => <li key={step.id}>
        {stepLabel(step)}{' · '}{step.status === 'running' ? '进行中' : step.status === 'completed' ? '已完成' : '失败'}
        {step.modelId && ' · ' + step.modelId}
        {step.providerId === 'builtin-deepseek' && ' · DeepSeek 官方'}
        {step.durationMs != null && ' · ' + step.durationMs + ' ms'}
        {step.summary && ' · ' + step.summary}
        {step.errorCode && ' · ' + step.errorCode}
      </li>)}</ol> : <p>暂无执行记录</p>}
    </details>}
  </div>;
}
