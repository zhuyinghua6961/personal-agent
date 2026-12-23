<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue';
import { ArrowUpRight, Search } from 'lucide-vue-next';
import { useRoute } from 'vue-router';
import { dateLabel } from '../api';
import { usePage } from '../paging';
import Feedback from '../components/Feedback.vue';
import ListState from '../components/ListState.vue';
import FilterToolbar from '../components/FilterToolbar.vue';
import PageHeading from '../components/PageHeading.vue';
import Pager from '../components/Pager.vue';
import RecordTable from '../components/RecordTable.vue';
import { missing, statusLabel, statusTone, timeValue, channelLabel, tracePath, type Turn, type TurnDetail } from './traces/trace';

const TraceWorkspace = defineAsyncComponent(() => import('./traces/TraceWorkspace.vue'));
const route = useRoute();
const form = ref({ channel: '', accountId: '', conversationId: '', status: '', from: '', to: '' });
const filterError = ref('');
const endDate = ref<HTMLInputElement>();
const queryView = ref<HTMLElement>();
const activeTurn = computed(() => typeof route.query.turn === 'string' && route.query.turn ? route.query.turn : undefined);
const detailCache = new Map<string, TurnDetail>();
let scroll = { main: 0, tableTop: 0, tableLeft: 0 };

const { items, loading, error, number, hasPrevious, hasNext, previous, next, refresh, reset } = usePage<Turn>(tracePath);
const selected = computed(() => items.value.find(turn => turn.id === activeTurn.value));

function filter() {
  if (form.value.from && form.value.to && form.value.from >= form.value.to) {
    filterError.value = '结束时间须晚于开始时间。';
    endDate.value?.focus();
    return;
  }
  filterError.value = '';
  const params = new URLSearchParams();
  for (const [key, raw] of Object.entries(form.value)) {
    const value = raw.trim();
    if (!value) continue;
    params.set(key, key === 'from' || key === 'to' ? new Date(value).toISOString() : value);
  }
  reset(params.toString());
}

watch(activeTurn, async (id, previousId) => {
  const main = queryView.value?.closest('main');
  const table = queryView.value?.querySelector('.table-scroll');
  if (id && !previousId) {
    scroll = { main: main?.scrollTop ?? 0, tableTop: table?.scrollTop ?? 0, tableLeft: table?.scrollLeft ?? 0 };
  } else if (!id && previousId) {
    await nextTick();
    queryView.value?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(previousId)}"]`)?.focus({ preventScroll: true });
    main?.scrollTo({ top: scroll.main });
    table?.scrollTo({ top: scroll.tableTop, left: scroll.tableLeft });
  }
});
</script>

<template>
  <section :class="{ 'trace-workspace-page': activeTurn }">
    <div v-show="!activeTurn" ref="queryView">
      <PageHeading title="对话轨迹" />
      <FilterToolbar collapsible>
        <form class="filters audit-filters surface" autocomplete="off" @submit.prevent="filter">
          <label>渠道<select v-model="form.channel" name="channel">
            <option value="">全部渠道</option><option value="web">网页</option><option value="desktop">桌面本地</option><option value="qq">QQ</option>
          </select></label>
          <label>用户 ID<input v-model="form.accountId" name="accountId" maxlength="256" spellcheck="false" /></label>
          <label>对话 / Session ID<input v-model="form.conversationId" name="conversationId" maxlength="36" spellcheck="false" /></label>
          <label>状态<select v-model="form.status" name="status">
            <option value="">全部状态</option>
            <option v-for="state in ['queued', 'generating', 'completed', 'failed']" :key="state" :value="state">{{ statusLabel(state) }}</option>
          </select></label>
          <label>开始时间<input v-model="form.from" name="from" type="datetime-local" /></label>
          <label>结束时间<input ref="endDate" v-model="form.to" name="to" type="datetime-local"
            :aria-invalid="Boolean(filterError)" :aria-describedby="filterError ? 'trace-filter-error' : undefined" /></label>
          <button class="primary" type="submit" :disabled="loading"><Search :size="16" aria-hidden="true" />{{ loading ? '查询中…' : '查询' }}</button>
          <Feedback id="trace-filter-error" :error="filterError" />
        </form>
      </FilterToolbar>
      <RecordTable label="对话轨迹列表" :loading="loading" sticky-actions>
        <table class="audit-table trace-query-table">
          <thead><tr><th scope="col">时间</th><th scope="col">渠道</th><th scope="col">用户</th><th scope="col">对话</th><th scope="col">问题</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="item in items" :key="item.id">
              <td class="date-cell"><time v-if="timeValue(item.queuedAt) !== undefined" :datetime="item.queuedAt">{{ dateLabel(item.queuedAt) }}</time><template v-else>{{ missing }}</template></td>
              <td>{{ channelLabel(item.channel) }}</td>
              <td class="audit-target" :title="item.accountId" translate="no">{{ item.accountId }}</td>
              <td class="audit-target mono" :title="item.conversationId" translate="no">{{ item.conversationId }}</td>
              <td class="audit-target" :title="item.query">{{ item.query || (item.channel === 'qq' ? 'QQ 消息' : missing) }}</td>
              <td><span class="badge state-dot" :class="statusTone(item.status)">{{ statusLabel(item.status) }}</span></td>
              <td><RouterLink class="trace-query-link link" :to="{ query: { ...route.query, turn: item.id } }" :data-turn="item.id">
                查看轨迹<ArrowUpRight :size="13" aria-hidden="true" />
              </RouterLink></td>
            </tr>
          </tbody>
        </table>
        <template #footer>
          <ListState :loading="loading" :error="error" :empty="!items.length" empty-text="没有匹配的对话。请调整查询条件。" @retry="refresh" />
          <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="loading" @previous="previous" @next="next" />
        </template>
      </RecordTable>
    </div>
    <TraceWorkspace v-if="activeTurn" :key="activeTurn" :turn-id="activeTurn" :summary="selected" :cache="detailCache" />
  </section>
</template>

<style scoped>
.trace-query-table { min-width: 700px; }
.trace-query-link { display: inline-flex; align-items: center; gap: 4px; min-height: 26px; white-space: nowrap; text-decoration: none; font-weight: 650; }
.trace-query-link:hover { text-decoration: underline; text-underline-offset: 3px; }
</style>

<style>
.content:has(> .trace-workspace-page) { padding: 0; overflow: hidden; }
.content > .trace-workspace-page { max-width: none; height: 100%; }
</style>
