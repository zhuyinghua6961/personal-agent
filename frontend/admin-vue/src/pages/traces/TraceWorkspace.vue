<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { ArrowDown, ArrowLeft, ArrowUp, Bot, ChevronRight, Download, MessageSquare, RefreshCw, Search, Wrench } from 'lucide-vue-next';
import { errorMessage, type Page } from '../../api';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';
import TraceEventDetail from './TraceEventDetail.vue';
import AgentTrace from './AgentTrace.vue';
import TraceTimeline from './TraceTimeline.vue';
import { dateTime, durationLabel, eventSearchText, lanes, missing, statusLabel, statusTone, timeValue,
  tracePath, turnEvents, type Lane, type TraceEvent, type Turn, type TurnDetail } from './trace';

const props = defineProps<{ turnId: string; summary?: Turn; cache: Map<string, TurnDetail> }>();
const route = useRoute();
const router = useRouter();
const returnQuery = computed(() => {
  const { turn, event, ...query } = route.query;
  return query;
});

interface Round {
  turn: Turn;
  number: number;
  detail?: TurnDetail;
  error?: string;
  loading?: boolean;
}

const controller = new AbortController();
onBeforeUnmount(() => controller.abort());
const requestOptions = { signal: controller.signal };
const heading = ref<HTMLElement>();
const timeline = ref<InstanceType<typeof TraceTimeline>>();
const eventList = ref<HTMLElement>();
const rounds = shallowRef<Round[]>([]);
const anchorLoading = ref(true);
const anchorError = ref('');
const more = reactive({
  older: { cursor: null as string | null, loading: false, error: '' },
  newer: { cursor: null as string | null, loading: false, error: '' },
});
const lane = ref<Lane | ''>('');
const keyword = ref('');
const activeRound = ref(props.turnId);
const highlighted = ref<string>();
const expanded = computed(() => typeof route.query.event === 'string' ? route.query.event : undefined);
const icons = { user: MessageSquare, model: Bot, tool: Wrench };

const groups = computed(() => rounds.value.map(round => {
  const events = turnEvents(round.turn, round.detail);
  return { ...round, id: round.turn.id, queuedAt: round.turn.queuedAt, events,
    searchIndex: events.map(event => eventSearchText(event, round.turn)) };
}));
const term = computed(() => keyword.value.trim().toLocaleLowerCase());
const visibleGroups = computed(() => groups.value.map(group => ({
  ...group, events: group.events.filter((event, index) =>
    (!lane.value || lane.value === event.lane) && (!term.value || group.searchIndex[index].includes(term.value))),
})));
const filtered = computed(() => Boolean(lane.value || term.value));
const shownEvents = computed(() => visibleGroups.value.reduce((count, group) => count + group.events.length, 0));
const partial = computed(() => rounds.value.filter(round => !round.detail).length);
const directions = ['older', 'newer'] as const;
const hasMore = computed(() => directions.some(direction => more[direction].cursor));
const initialising = ref(true);
const visibleEvents = computed(() => new Set(visibleGroups.value.flatMap(group => group.events.map(event => event.id))));

function returnToQuery(event: MouseEvent, navigate: (event: MouseEvent) => unknown) {
  if (event.button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const href = router.resolve({ query: returnQuery.value }).fullPath;
  if (history.state?.back === href) {
    event.preventDefault();
    router.back();
  } else {
    void navigate(event);
  }
}

async function getDetail(id: string) {
  const cached = props.cache.get(id);
  if (cached) return cached;
  const detail = await api<TurnDetail>(tracePath + '/' + encodeURIComponent(id), requestOptions);
  if (!controller.signal.aborted && detail.channel !== 'qq' && ['completed', 'failed'].includes(detail.status)) {
    if (props.cache.size >= 150) props.cache.delete(props.cache.keys().next().value!);
    props.cache.set(id, detail);
  }
  return detail;
}

async function fillRound(round: Round): Promise<Round> {
  try {
    return { ...round, detail: await getDetail(round.turn.id), error: undefined, loading: false };
  } catch (error) {
    return { ...round, error: errorMessage(error), loading: false };
  }
}

async function retryRound(round: Round) {
  rounds.value = rounds.value.map(item => item === round ? { ...round, loading: true } : item);
  const result = await fillRound(round);
  if (!controller.signal.aborted) rounds.value = rounds.value.map(item => item.turn.id === round.turn.id ? result : item);
}

async function loadEdge(direction: 'older' | 'newer', limit = 5) {
  const edge = more[direction];
  const anchor = rounds.value[0];
  if (!edge.cursor || edge.loading || !anchor) return;
  const boundary = direction === 'older' ? rounds.value[0] : rounds.value.at(-1)!;
  const params = new URLSearchParams({ conversationId: anchor.turn.conversationId, cursor: edge.cursor, limit: String(limit) });
  if (anchor.turn.channel) params.set('channel', anchor.turn.channel);
  if (direction === 'newer') params.set('direction', 'newer');
  edge.loading = true;
  edge.error = '';
  try {
    const page = await api<Page<Turn>>(tracePath + '?' + params, requestOptions);
    const loaded = await Promise.all(page.items.map((turn, index) => fillRound({
      turn, number: boundary.number + (index + 1) * (direction === 'older' ? -1 : 1),
    })));
    if (controller.signal.aborted) return;
    let previousTop: number | undefined;
    if (direction === 'older' && !initialising.value) {
      previousTop = eventList.value?.querySelector<HTMLElement>(`[data-round-id="${CSS.escape(boundary.turn.id)}"]`)?.offsetTop;
    }
    rounds.value = direction === 'older' ? [...loaded.reverse(), ...rounds.value] : [...rounds.value, ...loaded];
    edge.cursor = page.nextCursor;
    if (previousTop !== undefined) {
      await nextTick();
      const list = eventList.value;
      const boundaryNode = list?.querySelector<HTMLElement>(`[data-round-id="${CSS.escape(boundary.turn.id)}"]`);
      if (list && boundaryNode) list.scrollTop += boundaryNode.offsetTop - previousTop;
      timeline.value?.reveal(activeRound.value);
    }
  } catch (error) {
    if (!controller.signal.aborted) edge.error = errorMessage(error);
  } finally {
    edge.loading = false;
  }
}

async function initialise() {
  anchorLoading.value = true;
  anchorError.value = '';
  try {
    const linkedTurn = expanded.value?.match(/^([\da-f-]{36})-(?:query|answer|step-.+)$/i)?.[1];
    const detail = await getDetail(linkedTurn ?? props.turnId);
    if (controller.signal.aborted) return;
    const turn = { accountId: props.summary?.accountId ?? '', ...detail };
    rounds.value = [{ turn, detail, number: detail.number }];
    activeRound.value = turn.id;
    more.older.cursor = detail.number > 1 ? detail.cursor : null;
    more.newer.cursor = detail.cursor;
    await Promise.all([loadEdge('older', 2), loadEdge('newer', 2)]);
  } catch (error) {
    if (!controller.signal.aborted) anchorError.value = errorMessage(error);
  } finally {
    if (!controller.signal.aborted) {
      anchorLoading.value = false;
      initialising.value = false;
      await nextTick();
      timeline.value?.reveal(rounds.value.find(round => round.turn.id === activeRound.value)?.turn.id ?? props.turnId);
      if (expanded.value && findEvent(expanded.value)) jumpToEvent(expanded.value, false);
      else jumpToRound(activeRound.value, false);
    }
  }
}

onMounted(() => {
  heading.value?.focus({ preventScroll: true });
  void initialise();
});

function markRound(id: string) {
  if (activeRound.value === id) return;
  activeRound.value = id;
  timeline.value?.reveal(id);
}

function jumpToRound(id: string, focus = true) {
  activeRound.value = id;
  highlighted.value = undefined;
  const target = eventList.value?.querySelector<HTMLElement>(`[data-round-id="${CSS.escape(id)}"] h3`);
  target?.scrollIntoView({ block: 'start', inline: 'nearest' });
  if (focus) target?.focus({ preventScroll: true });
}

function findEvent(id: string) {
  return visibleGroups.value.find(group => group.events.some(event => event.id === id));
}

function jumpToEvent(id: string, focus = true) {
  const group = findEvent(id);
  if (!group) return;
  activeRound.value = group.id;
  highlighted.value = id;
  const target = document.getElementById(id);
  target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (focus) target?.focus({ preventScroll: true });
}

function toggleEvent(event: TraceEvent, round: Round) {
  markRound(round.turn.id);
  highlighted.value = event.id;
  void router.replace({ query: { ...route.query, event: expanded.value === event.id ? undefined : event.id } });
}

function downloadTrace(detail: TurnDetail) {
  const file = new Blob([JSON.stringify(detail, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = `conversation-trace-${detail.id}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function summary(event: TraceEvent) {
  const text = event.text?.trimStart().slice(0, 240).trimEnd();
  if (text && event.type === 'answer') return text.replace(/^#{1,6} +/, '').replace(/\s+/g, ' ');
  return text || event.errorCode || event.step?.modelId || missing;
}
</script>

<template>
  <div class="trace-workspace">
    <header class="trace-toolbar">
      <div class="trace-toolbar-title">
        <RouterLink v-slot="{ href, navigate }" :to="{ query: returnQuery }" replace custom>
          <a :href="href" class="button compact" @click="returnToQuery($event, navigate)"><ArrowLeft :size="15" aria-hidden="true" />返回查询</a>
        </RouterLink>
        <h1 ref="heading" tabindex="-1">对话轨迹</h1>
      </div>
      <div class="trace-controls">
        <label class="trace-type"><span class="visually-hidden">事件类型</span>
          <select v-model="lane" name="eventType" :disabled="anchorLoading || !rounds.length">
            <option value="">全部事件类型</option>
            <option v-for="track in lanes" :key="track.id" :value="track.id">{{ track.label }}</option>
          </select>
        </label>
        <label class="search-field trace-search"><span class="visually-hidden">搜索已加载的事件</span>
          <Search :size="15" aria-hidden="true" />
          <input v-model="keyword" name="eventSearch" type="search" placeholder="搜索已加载的事件…" :disabled="anchorLoading || !rounds.length"
            maxlength="256" autocomplete="off" spellcheck="false" aria-describedby="trace-search-scope" />
        </label>
      </div>
    </header>

    <div v-if="anchorLoading || anchorError" class="trace-state" :aria-busy="anchorLoading">
      <p v-if="anchorLoading" class="muted" role="status">正在加载对话轨迹…</p>
      <Feedback :error="anchorError" />
      <button v-if="anchorError" type="button" @click="initialise"><RefreshCw :size="14" aria-hidden="true" />重试加载轨迹</button>
    </div>
    <template v-else>
      <TraceTimeline ref="timeline" :groups="groups" :visible-events="visibleEvents" :active-round="activeRound" :active-event="highlighted"
        @round="jumpToRound" @event="jumpToEvent" />
      <div class="trace-list-heading">
        <h2 id="trace-event-list-title">事件列表</h2>
        <p id="trace-search-scope" role="status">
          已加载 {{ rounds.length }} 轮 · {{ term ? '匹配' : '显示' }} {{ shownEvents }} 个事件
          <span v-if="hasMore"> · 搜索仅覆盖已加载轮次</span>
          <span v-else> · 已加载全部轮次</span>
          <span v-if="partial"> · {{ partial }} 轮仅有摘要</span>
        </p>
        <div v-if="hasMore" class="edge-control">
          <template v-for="direction in directions" :key="direction">
            <button v-if="more[direction].cursor" class="compact" type="button"
              :disabled="more[direction].loading" @click="loadEdge(direction)">
              <component :is="direction === 'older' ? ArrowUp : ArrowDown" :size="14" aria-hidden="true" />
              {{ more[direction].loading ? '正在加载…' : direction === 'older' ? '加载更早轮次' : '加载较新轮次' }}
            </button>
          </template>
        </div>
        <template v-for="direction in directions" :key="direction">
          <Feedback v-if="more[direction].error" class="edge-error"
            :error="(direction === 'older' ? '更早轮次加载失败。' : '较新轮次加载失败。') + more[direction].error" />
        </template>
      </div>
      <div ref="eventList" class="trace-event-list" role="region" aria-labelledby="trace-event-list-title" tabindex="0">
        <p v-if="!shownEvents" class="event-empty">没有匹配的事件。可调整搜索或事件类型。</p>
        <template v-for="group in visibleGroups" :key="group.id">
          <section v-if="group.events.length || group.error || !filtered" class="event-group" :data-round-id="group.id" :class="{ current: group.id === activeRound }">
            <header class="event-group-heading">
              <h3 tabindex="-1">第 {{ group.number }} 轮</h3>
              <time v-if="timeValue(group.queuedAt) !== undefined" :datetime="group.queuedAt">{{ dateTime(group.queuedAt) }}</time>
              <span v-else>{{ missing }}</span>
              <span class="badge state-dot" :class="statusTone(group.detail?.status ?? group.turn.status)">{{ statusLabel(group.detail?.status ?? group.turn.status) }}</span>
              <span v-if="group.detail && !group.detail.steps.length" class="legacy-note">无执行步骤</span>
              <button v-if="group.detail" class="compact round-download" type="button"
                :aria-label="`下载本轮轨迹（第 ${group.number} 轮）`" @click="downloadTrace(group.detail)">
                <Download :size="14" aria-hidden="true" />下载本轮轨迹
              </button>
            </header>
            <div v-if="group.error" class="round-error">
              <Feedback :error="group.error" />
              <button class="compact" type="button" :disabled="group.loading" @click="retryRound(group)">
                <RefreshCw :size="13" :class="{ spin: group.loading }" aria-hidden="true" />
                {{ group.loading ? '正在加载…' : '重试加载完整详情' }}
              </button>
            </div>
            <AgentTrace v-if="group.id === activeRound && group.turn.channel === 'web'" :key="group.id" :turn-id="group.id" />
            <ol class="event-rows">
              <li v-for="event in group.events" :key="event.id" :class="{ 'event-highlighted': event.id === highlighted }">
                <button :id="event.id" class="event-row" type="button" :aria-expanded="event.id === expanded"
                  :aria-controls="event.id + '-detail'" @click="toggleEvent(event, group)">
                  <span class="event-type" :data-lane="event.lane">
                    <span class="event-icon"><component :is="icons[event.lane]" :size="14" aria-hidden="true" /></span>
                    <strong>{{ event.label }}</strong>
                  </span>
                  <span class="event-summary">{{ summary(event) }}</span>
                  <span class="event-duration">{{ event.duration != null ? durationLabel(event.duration) : '' }}</span>
                  <span v-if="event.status" class="badge state-dot event-status" :class="statusTone(event.status)">{{ statusLabel(event.status) }}</span>
                  <span v-else class="event-status muted">{{ timeValue(event.start) === undefined ? missing : '已记录' }}</span>
                  <ChevronRight class="event-chevron" :size="16" aria-hidden="true" />
                </button>
                <div :id="event.id + '-detail'" :hidden="event.id !== expanded">
                  <TraceEventDetail v-if="event.id === expanded" :event="event" :turn="group.turn" :complete="Boolean(group.detail)" />
                </div>
              </li>
            </ol>
          </section>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.trace-workspace {
  display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0;
  background: var(--surface);
}
.trace-toolbar {
  flex: none; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 18px;
  padding: 12px 20px; border-block-end: 1px solid var(--divider);
}
.trace-toolbar-title, .trace-controls { display: flex; align-items: center; gap: 10px; min-width: 0; }
.trace-toolbar-title { gap: 14px; }
.trace-toolbar h1 { font-size: 21px; }
.trace-toolbar .button { color: var(--accent-hover); }
.trace-controls select { width: 134px; padding-block: 5px; color: var(--ink); }
.trace-search { position: relative; display: flex; align-items: center; width: min(250px, 30vw); }
.trace-search input { width: 100%; }
.trace-state { padding: 20px; overflow: auto; }
.trace-workspace :deep([data-lane="user"]) { --lane-ink: var(--info-ink); --lane-fill: var(--info-surface); }
.trace-workspace :deep([data-lane="model"]) { --lane-ink: var(--text); --lane-fill: var(--accent-soft); }
.trace-workspace :deep([data-lane="tool"]) { --lane-ink: var(--success-ink); --lane-fill: var(--success-surface); }
.trace-list-heading {
  flex: none; display: flex; flex-wrap: wrap; align-items: center;
  gap: 5px 14px; min-height: 45px; padding: 7px 20px; border-block-end: 1px solid var(--divider);
}
.trace-list-heading p { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.trace-event-list {
  flex: 1; position: relative; min-height: 0; overflow: auto; overscroll-behavior: contain; scroll-padding-block: 8px;
  overflow-anchor: none;
  padding-block-end: env(safe-area-inset-bottom);
}
.trace-event-list:focus-visible { outline-offset: -3px; }
.event-group-heading {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 14px; padding: 8px 20px;
  border-block-end: 1px solid var(--divider); background: var(--rail); color: var(--muted); font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.event-group-heading h3 { color: var(--ink); font-size: 13px; font-weight: 700; }
.event-group.current .event-group-heading { background: var(--accent-soft); }
.event-group.current h3 { color: var(--accent-hover); }
.event-group:not(:first-child) .event-group-heading { border-block-start: 1px solid var(--divider); }
.round-download { margin-inline-start: auto; align-self: center; }
.event-rows { list-style: none; margin: 0; padding: 0; }
.event-rows > li { border-block-end: 1px solid var(--divider); content-visibility: auto; contain-intrinsic-block-size: auto 39px; }
.event-row {
  display: grid; grid-template-columns: 154px minmax(0, 1fr) 78px 76px 16px; gap: 11px;
  width: 100%; min-height: 39px; padding: 5px 20px; text-align: start; justify-content: stretch;
  border: 0; border-radius: 0; font-size: 13px; font-weight: 400;
}
.event-row:focus-visible { outline-offset: -3px; }
.event-highlighted > .event-row, .event-row[aria-expanded="true"] { background: var(--accent-soft); }
.event-row:hover:enabled { background: var(--rail); }
.event-type { display: flex; align-items: center; gap: 8px; min-width: 0; }
.event-type strong, .event-summary { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.event-type strong { font-weight: 650; }
.event-icon { flex: none; display: grid; place-items: center; width: 24px; height: 24px; border-radius: 5px; color: var(--lane-ink); background: var(--lane-fill); }
.event-duration { text-align: end; color: var(--muted); font-variant-numeric: tabular-nums; }
.event-status { font-size: 12px; justify-self: start; }
.event-chevron { color: var(--muted); }
.event-row[aria-expanded="true"] .event-chevron { transform: rotate(90deg); }
.edge-control { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-inline-start: auto; }
.edge-control button { color: var(--accent-hover); }
.edge-error { flex-basis: 100%; margin: 0; }
.event-empty, .round-error { padding: 12px 20px; }
.event-empty { color: var(--muted); }
@media (max-width: 720px) {
  .trace-toolbar, .trace-list-heading, .event-group-heading { padding-inline: 12px; }
  .edge-control { margin-inline-start: 0; }
  .trace-toolbar { padding-block: 8px; }
  .trace-toolbar h1 { font-size: 18px; }
  .trace-controls { width: 100%; }
  .trace-search { width: auto; flex: 1; min-width: 0; }
  .trace-controls select { width: 122px; }
  .event-row {
    grid-template-columns: minmax(0, 1fr) auto auto 16px; gap: 0 8px; padding: 5px 12px 6px;
  }
  .event-rows > li { contain-intrinsic-block-size: auto 56px; }
  .event-type { grid-column: 1; }
  .event-duration { grid-column: 2; grid-row: 1; }
  .event-status { grid-column: 3; grid-row: 1; }
  .event-chevron { grid-column: 4; grid-row: 1; }
  .event-summary { grid-column: 1 / -1; margin-inline-start: 32px; }
}
</style>
