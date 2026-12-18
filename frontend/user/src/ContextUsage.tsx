import { useEffect, useId, useRef, useState } from 'react';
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
  const [openBy, setOpenBy] = useState<'hover' | 'focus' | 'click'>();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const open = openBy != null;

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpenBy(undefined);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (root.current?.contains(document.activeElement)) trigger.current?.focus();
      setOpenBy(undefined);
    }
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('keydown', dismissOnEscape, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('keydown', dismissOnEscape, true);
    };
  }, [open]);

  const matchSnapshot = (message: Message | undefined) => {
    if (!message || message.role !== 'assistant' || message.modelId !== model?.id) return undefined;
    const candidate = message.contextBudget;
    return candidate?.contextWindow === model?.contextWindow && candidate?.outputReserve === model?.outputReserve &&
      candidate?.tokenizer === model?.tokenizer ? candidate : undefined;
  };
  const latest = messages?.at(-1)?.role === 'assistant' ? messages.at(-1) : undefined;
  const inFlight = latest != null && (latest.status === 'queued' || latest.status === 'generating');
  const latestSnapshot = matchSnapshot(latest);
  let fallbackMessage: Message | undefined;
  let fallbackSnapshot: ContextBudget | undefined;
  if (messages && (!latestSnapshot || (inFlight && latestSnapshot.inputTokensActual == null))) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const candidateMessage = messages[i];
      if (candidateMessage === latest) continue;
      const candidateSnapshot = matchSnapshot(candidateMessage);
      if (candidateSnapshot && (candidateSnapshot.submitted || candidateSnapshot.inputTokensActual != null)) {
        fallbackMessage = candidateMessage;
        fallbackSnapshot = candidateSnapshot;
        break;
      }
    }
  }
  const snapshot = latestSnapshot ?? fallbackSnapshot;
  const reference = latestSnapshot ? latest : (fallbackMessage ?? latest);
  const window = model?.contextWindow;
  const reserve = model?.outputReserve;
  const limit = window != null && reserve != null ? window - reserve : undefined;
  const tokenizer = model?.tokenizer;
  const draft = prompt.trim();
  const estimate = draft && limit != null && tokenizer ? draftTokens(draft, tokenizer) + 4 : undefined;
  const priorInput = snapshot?.inputTokensEstimate;
  const responseTokens = estimate != null && reference?.status === 'completed' && reference.content
    ? draftTokens(reference.content, tokenizer) + 4 : 0;
  const draftInput = estimate == null ? undefined : priorInput == null ? estimate : priorInput + responseTokens + estimate;
  const submitted = snapshot?.submitted ? snapshot : undefined;
  const input = submitted?.inputTokensActual;
  const output = submitted?.outputTokensActual;
  const actualUsed = input != null && output != null ? input + output : undefined;
  const fallbackSubmitted = fallbackSnapshot?.submitted ? fallbackSnapshot : undefined;
  const fallbackActual = fallbackSubmitted?.inputTokensActual != null && fallbackSubmitted?.outputTokensActual != null
    ? fallbackSubmitted.inputTokensActual + fallbackSubmitted.outputTokensActual : undefined;
  const generatingEstimate = inFlight && actualUsed == null
    ? (submitted?.inputTokensEstimate ?? fallbackActual ?? fallbackSubmitted?.inputTokensEstimate)
    : undefined;
  const used = actualUsed ?? generatingEstimate;
  const isEstimatedDisplay = actualUsed == null && generatingEstimate != null;
  const fraction = used != null && window != null && window > 0 ? used / window : undefined;

  return <div className="context-usage" ref={root}
    onPointerEnter={(event) => {
      if (event.pointerType === 'mouse') setOpenBy((current) => current ?? 'hover');
    }}
    onPointerLeave={(event) => {
      if (event.pointerType === 'mouse') setOpenBy((current) => current === 'hover' ? undefined : current);
    }}
    onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node)) setOpenBy(undefined);
    }}>
    <button ref={trigger} type="button" className="icon-button context-trigger" aria-label="上下文用量"
      aria-expanded={open} aria-controls={panelId} aria-describedby={open ? panelId + '-status' : undefined}
      onFocus={(event) => {
        if (event.currentTarget.matches(':focus-visible')) setOpenBy('focus');
      }}
      onClick={() => setOpenBy((current) => current === 'click' ? undefined : 'click')}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle className="context-track" cx="8" cy="8" r="6" />
        {fraction != null && fraction > 0 && <circle className="context-progress" cx="8" cy="8" r="6"
          pathLength="100" strokeDasharray={Math.min(fraction, 1) * 100 + ' 100'} transform="rotate(-90 8 8)" />}
      </svg>
    </button>
    <div className="context-flyout" hidden={!open}>
      <section className="context-panel" id={panelId} aria-labelledby={panelId + '-title'} tabIndex={0}>
        <header className="context-heading">
          <h2 id={panelId + '-title'}>上下文窗口</h2>
          <span id={panelId + '-status'}>
            {fraction != null ? (isEstimatedDisplay ? '生成中 · 约 ' : '已用 ') + percent.format(fraction) : '暂无实际用量'}
          </span>
        </header>
        {window != null && <p className="context-total">{used == null ? '窗口容量 ' + quantity.format(window)
          : (isEstimatedDisplay ? '约 ' : '') + quantity.format(used) + ' / ' + quantity.format(window)} tokens</p>}
        {window == null && <p>所选模型未提供窗口容量。</p>}
        <dl>
          {input != null && <><dt>实际输入</dt><dd>{quantity.format(input)}</dd></>}
          {input == null && submitted && <><dt>已提交输入（估算）</dt><dd>{quantity.format(submitted.inputTokensEstimate)}</dd></>}
          {output != null && <><dt>实际输出</dt><dd>{quantity.format(output)}</dd></>}
          {reserve != null && <><dt>预留输出</dt><dd>{quantity.format(reserve)}</dd></>}
          {limit != null && <><dt>有效输入上限</dt><dd>{quantity.format(limit)}</dd></>}
          {draftInput != null && <><dt>{priorInput == null ? '草稿文本（估算）' : '预计输入（含草稿）'}</dt><dd>{quantity.format(draftInput)}</dd></>}
          {submitted && <><dt>缓存命中</dt><dd>{cacheUsageLabel(submitted)}</dd></>}
        </dl>
        {snapshot && (snapshot.historyTokens != null || snapshot.attachmentTokens != null ||
          snapshot.webTokens != null || snapshot.compressionBeforeTokens != null) && <>
          <h3 className="context-breakdown">最近一轮输入明细（估算）</h3>
          <dl>
            {snapshot.historyTokens != null && <><dt>对话历史</dt><dd>{quantity.format(snapshot.historyTokens)}</dd></>}
            {snapshot.attachmentTokens != null && <><dt>附件</dt><dd>{quantity.format(snapshot.attachmentTokens)}</dd></>}
            {snapshot.webTokens != null && <><dt>网页资料</dt><dd>{quantity.format(snapshot.webTokens)}</dd></>}
            {snapshot.compressionBeforeTokens != null && <>
              <dt>压缩前后</dt><dd>{quantity.format(snapshot.compressionBeforeTokens)} → {quantity.format(snapshot.inputTokensEstimate)}</dd>
            </>}
          </dl>
        </>}
        {hasAttachments && <p>新附件的用量将在读取后计入。</p>}
        {tokenizer === 'utf8' && (draftInput != null || snapshot) && <p>输入估算按字节计算。</p>}
      </section>
    </div>
  </div>;
}
