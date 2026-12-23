<script setup lang="ts">
import { computed, ref } from 'vue';
import { Copy } from 'lucide-vue-next';
import MarkdownIt from 'markdown-it';
import { dateTime, durationLabel, missing, type TraceEvent, type Turn } from './trace';

const props = defineProps<{ event: TraceEvent; turn: Turn; complete: boolean }>();
const copyStatus = ref('');
const markdown = new MarkdownIt({ html: false, linkify: false }).disable('image');
markdown.validateLink = (value) => {
  try {
    const url = new URL(value);
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
};
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index].attrSet('target', '_blank');
  tokens[index].attrSet('rel', 'noopener noreferrer');
  return renderer.renderToken(tokens, index, options);
};

markdown.renderer.rules.heading_open = (tokens, index) => Number(tokens[index].tag.slice(1)) < 3 ? '<h5>' : '<h6>';
markdown.renderer.rules.heading_close = (tokens, index) => Number(tokens[index].tag.slice(1)) < 3 ? '</h5>' : '</h6>';
markdown.renderer.rules.table_open = () => '<div class="markdown-scroll" role="region" aria-label="回答表格" tabindex="0"><table>';
markdown.renderer.rules.table_close = () => '</table></div>';
const renderFence = markdown.renderer.rules.fence!;
markdown.renderer.rules.fence = (tokens, index, options, env, renderer) =>
  renderFence(tokens, index, options, env, renderer).replace('<pre>', '<pre tabindex="0" aria-label="代码块">');

const html = computed(() => props.event.type === 'answer' && props.complete && props.event.text
  ? markdown.render(props.event.text) : '');
const localTrace = computed(() => {
  const trace = props.event.step?.activity?.localTrace;
  return trace?.length ? JSON.stringify(trace, null, 2) : '';
});
const metadata = computed(() => {
  const { event, turn } = props;
  const mcp = event.step?.activity?.mcp;
  const ids = [
    { label: '对话 ID', value: turn.conversationId, copy: true },
    { label: '轮次 ID', value: turn.id, copy: true },
  ];
  return event.step ? [
    { label: '步骤名称', value: event.step.kind, copy: true },
    { label: '步骤 ID', value: event.step.id, copy: true },
    ...(event.step.activity?.localCallId ? [{ label: '本机调用 ID', value: event.step.activity.localCallId, copy: true }] : []),
    event.step.providerId === 'builtin-deepseek'
      ? { label: '能力来源', value: 'DeepSeek 官方' }
      : { label: '供应商 ID', value: event.step.providerId, copy: true },
    { label: '模型 ID', value: event.step.modelId, copy: true },
    ...(mcp ? [
      { label: 'MCP 服务', value: mcp.name },
      { label: 'MCP 工具', value: mcp.tool },
      { label: '选择方式', value: mcp.mode === 'auto' ? '自动匹配' : mcp.mode === 'manual' ? '手动选择' : undefined },
      { label: '确认', value: ({ pending: '已发起', allowed: '已允许', skipped: '已跳过' } as Record<string, string>)[mcp.confirmation ?? ''] },
      { label: '阶段', value: ({ prepare: '准备连接', discover: '检查工具', call: '调用工具', selection: '选择连接' } as Record<string, string>)[mcp.phase ?? ''] },
      { label: '上游 HTTP 状态', value: mcp.httpStatus?.toString() },
      { label: '重试时间', value: mcp.retryAt ? dateTime(mcp.retryAt, true) : undefined },
      { label: '返回条数', value: mcp.resultCount?.toString() },
      { label: '请求 ID', value: mcp.requestId, copy: true },
      { label: '源轮次 ID', value: mcp.sourceTurnId, copy: true },
    ].filter(({ value }) => value !== undefined) : []),
    { label: '开始时间', value: dateTime(event.start, true) },
    { label: '结束时间', value: dateTime(event.finish, true) },
    { label: '耗时', value: durationLabel(event.duration) },
    { label: '错误码', value: event.errorCode, copy: true }, ...ids,
  ] : [
    { label: '消息 ID', value: event.messageId, copy: true },
    { label: '记录时间', value: dateTime(event.start, true) },
    ...(event.type === 'answer' && event.status === 'failed' ? [{ label: '错误码', value: event.errorCode, copy: true }] : []),
    ...ids,
  ];
});

async function copy(value: string, label: string) {
  try {
    await navigator.clipboard.writeText(value);
    copyStatus.value = '已复制' + label;
  } catch {
    copyStatus.value = '复制失败，请选中文本后手动复制。';
  }
}
</script>

<template>
  <div class="event-detail">
    <div class="detail-content">
      <div class="detail-content-heading">
        <h4>{{ event.type === 'step' ? '执行摘要' : event.type === 'query' ? '完整提问' : '完整回答' }}</h4>
        <button v-if="event.text" class="compact" type="button" @click="copy(event.text, '内容')"><Copy :size="13" aria-hidden="true" />复制内容</button>
      </div>
      <p v-if="!complete" class="muted">当前显示列表摘要。</p>
      <div v-if="html" class="trace-markdown" v-html="html"></div>
      <p v-else class="detail-text" :class="{ muted: !event.text }">{{ event.text || missing }}</p>
      <details v-if="localTrace" class="local-trace">
        <summary>本机执行记录</summary>
        <button class="compact" type="button" @click="copy(localTrace, '本机执行记录')">复制记录</button>
        <pre tabindex="0" aria-label="本机执行记录">{{ localTrace }}</pre>
      </details>
    </div>
    <dl class="metadata detail-metadata">
      <template v-for="field in metadata" :key="field.label">
        <dt>{{ field.label }}</dt>
        <dd>
          <span :class="{ mono: field.copy && field.value }" :translate="field.copy ? 'no' : undefined">{{ field.value || missing }}</span>
          <button v-if="field.copy && field.value" class="icon-button" type="button" :aria-label="'复制' + field.label"
            @click="copy(field.value, field.label)"><Copy :size="13" aria-hidden="true" /></button>
        </dd>
      </template>
    </dl>
    <p class="copy-status" role="status">{{ copyStatus }}</p>
  </div>
</template>

<style scoped>
.event-detail { display: grid; grid-template-columns: minmax(0, 1fr) minmax(280px, 34%); gap: 8px 22px; padding: 14px 16px; background: var(--canvas); border-block-start: 1px solid var(--divider); }
.detail-content { min-width: 0; }
.detail-content-heading { display: flex; justify-content: space-between; gap: 12px; align-items: center; margin-bottom: 9px; }
.detail-content-heading h4 { margin: 0; }
.detail-content-heading button { color: var(--accent-hover); }
.detail-text, .trace-markdown { max-width: 72ch; overflow-wrap: anywhere; }
.detail-text { white-space: pre-wrap; }
.local-trace pre { overflow: auto; max-height: 28rem; padding: 10px; background: var(--surface-subtle); }
.detail-metadata { align-content: start; font-size: 12px; column-gap: 9px; row-gap: 4px; align-items: baseline; padding-inline-start: 16px; border-inline-start: 1px solid var(--divider); font-variant-numeric: tabular-nums; }
.detail-metadata dd { display: flex; align-items: center; gap: 3px; }
.detail-metadata button { width: 26px; height: 26px; min-height: 26px; flex: none; }
.copy-status { grid-column: 1 / -1; color: var(--muted); font-size: 12px; }
.copy-status:empty { position: absolute; }
.trace-markdown > :deep(:first-child) { margin-block-start: 0; }
.trace-markdown > :deep(:last-child) { margin-block-end: 0; }
.trace-markdown :deep(p + p) { margin-block-start: 10px; }
.trace-markdown :deep(a) { color: var(--accent-hover); text-underline-offset: 2px; }
.trace-markdown :deep(pre) {
  overflow: auto;
  max-width: 100%;
  padding: 12px 14px;
  border: 1px solid var(--code-border);
  border-radius: var(--control-radius);
  background: var(--code-bg);
  color: var(--code-ink);
  font-family: var(--mono-font);
  font-size: 12.5px;
}
.trace-markdown :deep(code) {
  padding: 0.12em 0.36em;
  border-radius: 4px;
  background: var(--surface-subtle);
  font-family: var(--mono-font);
  font-size: 0.9em;
}
.trace-markdown :deep(pre code) { padding: 0; background: transparent; color: inherit; }
.trace-markdown :deep(h5), .trace-markdown :deep(h6) { margin: 1em 0 .35em; font-size: 1em; }
.trace-markdown :deep(.markdown-scroll) { overflow-x: auto; max-width: 100%; margin-block: 9px; }
.trace-markdown :deep(table) { width: auto; }
.trace-markdown :deep(th), .trace-markdown :deep(td) { height: auto; padding: 5px 9px; }
.trace-markdown :deep(th) { position: static; }
@media (max-width: 820px) {
  .event-detail { grid-template-columns: minmax(0, 1fr); gap: 12px; padding-inline: 12px; }
  .detail-metadata { border-inline-start: 0; border-block-start: 1px solid var(--divider); padding: 10px 0 0; }
}
</style>
