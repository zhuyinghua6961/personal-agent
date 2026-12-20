<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { activeAgentStep, agentActions, agentStatuses, latestAgentProgress, type AgentActivity } from '../../../../agent-activity';
import { errorMessage, type Page } from '../../api';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';
import { dateTime, durationLabel, tracePath } from './trace';

const props = defineProps<{ turnId: string }>();
type AgentTracePage = Page<AgentActivity> & { lastActivityId: string; running: boolean };

const controller = new AbortController();
const events = ref<AgentActivity[]>([]);
const before = ref<string | null>(null);
const loading = ref(true);
const error = ref('');
const olderError = ref('');
const moreLoading = ref(false);
const connection = ref('');
const groups = computed(() => {
  const sessions = new Map<string, AgentActivity[]>();
  for (const event of events.value) {
    const session = sessions.get(event.sessionId);
    if (session) session.push(event);
    else sessions.set(event.sessionId, [event]);
  }
  return [...sessions.entries()];
});

const now = ref(Date.now());
let tick: ReturnType<typeof setInterval> | undefined;
let stream: EventSource | undefined;

function subscribe(after: string) {
  const params = new URLSearchParams({ turnId: props.turnId, after });
  const source = new EventSource('/v1/admin/conversation-trace-events?' + params);
  stream = source;
  source.onopen = () => {
    connection.value = '实时同步';
    if (tick === undefined) tick = setInterval(() => { now.value = Date.now(); }, 1000);
  };
  source.onerror = () => {
    connection.value = source.readyState === EventSource.CLOSED ? '同步已停止' : '正在重连…';
  };
  source.addEventListener('turn.closed', () => {
    connection.value = '';
    clearInterval(tick);
    tick = undefined;
    source.close();
  });
  source.addEventListener('agent.activity', (frame: MessageEvent<string>) => {
    const item = JSON.parse(frame.data) as AgentActivity;
    if (item.turnId !== props.turnId || events.value.some(event => event.id === item.id)) return;
    events.value = [item, ...events.value];
  });
}

const path = () => tracePath + '/' + encodeURIComponent(props.turnId) + '/agents';

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const state = await api<AgentTracePage>(path(), { signal: controller.signal });
    if (controller.signal.aborted) return;
    events.value = state.items;
    before.value = state.nextCursor;
    if (state.running) subscribe(state.lastActivityId);
  } catch (failure) {
    if (!controller.signal.aborted) error.value = errorMessage(failure);
  } finally {
    loading.value = false;
  }
}

async function older() {
  if (!before.value || moreLoading.value) return;
  moreLoading.value = true;
  olderError.value = '';
  try {
    const state = await api<AgentTracePage>(path() + '?before=' + encodeURIComponent(before.value), { signal: controller.signal });
    if (controller.signal.aborted) return;
    const seen = new Set(events.value.map(({ id }) => id));
    events.value = [...events.value, ...state.items.filter(({ id }) => !seen.has(id))];
    before.value = state.nextCursor;
  } catch (failure) {
    if (!controller.signal.aborted) olderError.value = errorMessage(failure);
  } finally {
    moreLoading.value = false;
  }
}

onMounted(() => void load());
onBeforeUnmount(() => {
  controller.abort();
  clearInterval(tick);
  stream?.close();
});
</script>

<template>
  <section v-if="loading || error || connection || groups.length" class="agent-trace" aria-label="子 Agent 轨迹">
    <header>
      <h4>子 Agent</h4>
      <span v-if="connection" class="muted" role="status">{{ connection }}</span>
    </header>
    <p v-if="loading" role="status" class="muted">正在读取子 Agent 轨迹…</p>
    <Feedback v-if="error" :error="error" />
    <button v-if="error" type="button" class="compact" @click="load">重试</button>
    <details v-for="[session, items] in groups" :key="session" open>
      <summary><strong>{{ items[0].name }}</strong> <span class="muted">{{ agentStatuses[items[0].status] ?? items[0].status }}</span></summary>
      <ol>
        <li v-for="item in latestAgentProgress(items).reverse()" :key="item.id">
          <div class="agent-trace-entry">
            <strong>{{ agentActions[item.kind] ?? item.kind }}</strong>
            <span v-if="item.tool" class="muted">{{ item.tool }}</span>
            <span v-if="item.modelId" class="muted">{{ item.modelId }}</span>
            <span class="muted">版本 {{ item.version }}</span>
            <span v-if="item.attemptId" class="muted">尝试 {{ item.attemptId.slice(0, 8) }}</span>
            <span v-if="item.durationMs != null" class="muted">{{ durationLabel(item.durationMs) }}</span>
            <span v-else-if="connection && activeAgentStep(items)?.id === item.id" class="muted">{{ durationLabel(Math.max(0, now - Date.parse(item.at))) }}</span>
            <time :datetime="item.at">{{ dateTime(item.at, true) }}</time>
          </div>
          <p v-if="item.goal">{{ item.goal }}</p>
          <p v-if="item.summary">{{ item.summary }}</p>
          <p v-if="item.source">{{ item.source }}</p>
          <p v-if="item.reportDetails?.sources?.length">来源 {{ item.reportDetails.sources.map(({ title }) => title).join('、') }}</p>
          <ul v-if="item.reportDetails?.issues?.length" aria-label="验收问题">
            <li v-for="(issue, index) in item.reportDetails.issues" :key="index">{{ issue }}</li>
          </ul>
          <ul v-if="item.reportDetails?.unresolved?.length" aria-label="未解决项">
            <li v-for="(issue, index) in item.reportDetails.unresolved" :key="index">{{ issue }}</li>
          </ul>
          <p v-if="item.artifact">{{ item.artifact.name }}</p>
          <code v-if="item.errorCode">{{ item.errorCode }}</code>
          <pre v-if="item.report != null">{{ typeof item.report === 'string' ? item.report : JSON.stringify(item.report, null, 2) }}</pre>
        </li>
      </ol>
    </details>
    <Feedback v-if="olderError" :error="olderError" />
    <button v-if="before" type="button" class="compact" :disabled="moreLoading" @click="older">
      {{ moreLoading ? '正在加载…' : '查看更早活动' }}
    </button>
  </section>
</template>

<style scoped>
.agent-trace { padding: 8px 12px; border-block-end: 1px solid var(--divider); }
header, .agent-trace-entry { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; }
h4 { margin: 0; font-size: 13px; }
details { margin-block: 6px; }
summary { cursor: pointer; }
ol { margin: 4px 0 8px; padding-inline-start: 20px; }
li { margin-block: 6px; }
time, .muted { font-size: 12px; }
p, pre { margin: 4px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
