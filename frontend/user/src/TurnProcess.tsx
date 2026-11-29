import type { Message, TurnStep } from './conversations';

const labels: Record<string, [string, string]> = {
  retry: ['准备回答', '重试'],
  queue: ['排队中', '排队'],
  intent: ['识别意图', '意图识别'],
  ocr: ['正在识别图片／文档', 'OCR'],
  document: ['正在识别图片／文档', '文档解析'],
  web_search: ['正在搜索网页', '网页搜索'],
  web_fetch: ['正在读取网页', '网页读取'],
  reasoning: ['思考中', '公开推理状态'],
  model: ['准备回答', '问答模型'],
  fallback: ['正在切换备用模型', '切换备用模型'],
};

function stepLabel(step: TurnStep) {
  return labels[step.kind]?.[1] ?? step.kind;
}

export function TurnProcess({ message }: { message: Message }) {
  const { status, content, steps = [] } = message;
  const active = status === 'queued' || status === 'generating';
  const latest = steps.at(-1);
  const running = [...steps].reverse().find((step) => step.status === 'running');
  const stage = status === 'queued' ? '排队中' : content ? '正在回答'
    : latest?.kind === 'fallback' ? labels.fallback[0]
    : latest?.status === 'failed' && (latest.kind === 'ocr' || latest.kind === 'intent') ? stepLabel(latest) + '失败'
    : (running && labels[running.kind]?.[0]) || '准备回答';

  return <div className="turn-process">
    {active && <div role="status" className="message-status" data-status={status}>{stage}</div>}
    {status === 'completed' && <div className="message-status" data-status={status}>已完成</div>}
    {status === 'failed' && <div className="message-status" data-status={status}>生成失败</div>}
    {(!active || steps.length > 0) && <details>
      <summary>执行过程</summary>
      {steps.length ? <ol>{steps.map((step) => <li key={step.id}>
        {stepLabel(step)}{' · '}{step.status === 'running' ? '进行中' : step.status === 'completed' ? '已完成' : '失败'}
        {step.modelId && ' · ' + step.modelId}
        {step.durationMs != null && ' · ' + step.durationMs + ' ms'}
        {step.summary && ' · ' + step.summary}
        {step.errorCode && ' · ' + step.errorCode}
      </li>)}</ol> : <p>暂无执行记录</p>}
    </details>}
  </div>;
}
