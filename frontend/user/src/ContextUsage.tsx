import { ChevronDown, Gauge } from 'lucide-react';
import type { ContextBudget, Message } from './conversations';

export type ModelContext = { id: string; contextWindow?: number; outputReserve?: number; tokenizer?: string };
const quantity = new Intl.NumberFormat('zh-CN');
const bytes = new TextEncoder();

const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });

export function cacheUsageLabel(budget: ContextBudget) {
  const { cacheHitTokens: hit, inputTokensActual: input } = budget;
  if (hit == null) return '未知';
  return quantity.format(hit) + ' Token' + (input && input > 0 ? '（' + percent.format(hit / input) + '）' : '');
}

function draftTokens(text: string, tokenizer?: string) {
  if (tokenizer === 'utf8') return bytes.encode(text).length;
  let ascii = 0;
  let other = 0;
  for (const character of text) {
    if (character.charCodeAt(0) < 128) ascii++;
    else other += character.length;
  }
  return Math.ceil(ascii / 3.5 + other);
}

export function ContextUsage({ model, messages, prompt, hasAttachments }: {
  model?: ModelContext; messages?: readonly Message[]; prompt: string; hasAttachments: boolean;
}) {
  const latest = messages?.at(-1)?.role === 'assistant' ? messages.at(-1) : undefined;
  const candidate = latest?.modelId === model?.id ? latest?.contextBudget : undefined;
  const snapshot = candidate?.contextWindow === model?.contextWindow && candidate?.outputReserve === model?.outputReserve &&
    candidate?.tokenizer === model?.tokenizer ? candidate : undefined;
  const window = model?.contextWindow;
  const reserve = model?.outputReserve;
  const limit = window != null && reserve != null ? window - reserve : undefined;
  const tokenizer = model?.tokenizer;
  const estimate = limit != null && tokenizer ? draftTokens(prompt.trim(), tokenizer) + (prompt.trim() ? 4 : 0) : undefined;
  const priorInput = snapshot?.inputTokensEstimate;
  const responseTokens = latest?.status === 'completed' && latest.content ? draftTokens(latest.content, tokenizer) + 4 : 0;
  const total = estimate == null ? undefined : prompt.trim() && priorInput != null ? priorInput + responseTokens + estimate : estimate;
  const submitted = !prompt.trim() && snapshot?.submitted ? snapshot : undefined;
  const actual = submitted?.inputTokensActual;
  const displayed = submitted ? actual ?? submitted.inputTokensEstimate : total;
  const amount = displayed != null && (displayed > 0 || submitted) ? quantity.format(displayed) : '—';
  const label = actual != null ? '实际输入' : submitted ? '已提交估算' : '预计输入';
  const draftOnly = !submitted && (priorInput == null || hasAttachments);

  return <details className="context-usage">
    <summary aria-label="上下文用量">
      <Gauge size={16} aria-hidden="true" />
      <span className="context-amount" aria-live={submitted ? 'polite' : 'off'}>{label} {amount}{limit != null && ' / ' + quantity.format(limit)}</span>
      <ChevronDown className="disclosure-chevron" size={14} aria-hidden="true" />
    </summary>
    <div className="context-panel">
      {limit != null && window != null && reserve != null ? <>
        <dl>
          <dt>模型窗口</dt><dd>{quantity.format(window)} token</dd>
          <dt>预留输出</dt><dd>{quantity.format(reserve)} token</dd>
          <dt>有效输入上限</dt><dd>{quantity.format(limit)} token</dd>
          {candidate?.submitted && <><dt>最近一轮缓存命中</dt><dd>{cacheUsageLabel(candidate)}</dd></>}
          {snapshot && <>
            <dt className="context-breakdown">最近一轮输入明细（估算）</dt>
            {snapshot.historyTokens != null && <><dt>对话历史</dt><dd>{quantity.format(snapshot.historyTokens)}</dd></>}
            {snapshot.attachmentTokens != null && <><dt>附件</dt><dd>{quantity.format(snapshot.attachmentTokens)}</dd></>}
            {snapshot.webTokens != null && <><dt>网页资料</dt><dd>{quantity.format(snapshot.webTokens)}</dd></>}
            {snapshot.compressionBeforeTokens != null && <>
              <dt>压缩前后</dt><dd>{quantity.format(snapshot.compressionBeforeTokens)} → {quantity.format(snapshot.inputTokensEstimate)}</dd>
            </>}
          </>}
        </dl>
        {actual != null && <p>供应商报告的输入用量。</p>}
        {draftOnly && <p>{priorInput == null ? '草稿估算只计当前文本。' : '新附件的用量将在读取后计入。'}</p>}
        {tokenizer === 'utf8' && <p>该路由使用按字节计算的保守估算。</p>}
        {!draftOnly && !submitted && <p>草稿以最近一轮估算为基础，发送后以本轮资料及历史为准。</p>}
      </> : <p>选择有预算数据的模型后查看用量。</p>}
    </div>
  </details>;
}
