<script setup lang="ts">
import RecordTable from '../components/RecordTable.vue';
import FilterToolbar from '../components/FilterToolbar.vue';
import PageHeading from '../components/PageHeading.vue';
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { Pencil, Plus, RefreshCw, RotateCcw } from 'lucide-vue-next';
import { ApiError, dateLabel, errorMessage, payload } from '../api';
import { usePage } from '../paging';
import { api } from '../session';
import Feedback from '../components/Feedback.vue';
import ListState from '../components/ListState.vue';
import Pager from '../components/Pager.vue';
import SidePanel from '../components/SidePanel.vue';
import AnnouncementEditor from './announcements/AnnouncementEditor.vue';
import { collection, labels, tones, type Announcement, type DisplayStatus } from './announcements/contracts';

const status = ref('');
const selected = shallowRef<Announcement>();
const editor = shallowRef<{ item?: Announcement }>();
const error = ref('');
const notice = ref('');
const now = ref(Date.now());
const { items, loading, error: listError, number, hasPrevious, hasNext, previous, next, refresh, reset } =
  usePage<Announcement>(collection);

function display(item: Announcement): DisplayStatus {
  if (item.status !== 'published') return item.status;
  if (item.startsAt && Date.parse(item.startsAt) > now.value) return 'scheduled';
  if (item.endsAt && Date.parse(item.endsAt) <= now.value) return 'expired';
  return 'live';
}
const previewStatus = computed(() => selected.value && display(selected.value));
let clock: ReturnType<typeof setInterval>;
onMounted(() => {
  clock = setInterval(() => {
    const time = Date.now();
    if (status.value && ['scheduled', 'live', 'expired'].includes(status.value) && items.value.some(
      (item) => [item.startsAt, item.endsAt].some((value) => {
        const boundary = value ? Date.parse(value) : NaN;
        return boundary > now.value && boundary <= time;
      }),
    )) reset();
    now.value = time;
  }, 5000);
});
onUnmounted(() => clearInterval(clock));
watch(status, () => reset(status.value ? new URLSearchParams({ status: status.value }).toString() : ''));

function edit(item?: Announcement) {
  error.value = '';
  notice.value = '';
  editor.value = { item };
}
const working = ref(false);
async function update(suffix: string, method: 'POST' | 'PATCH', input: object, message: string) {
  if (working.value) return;
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const updated = await api<Announcement>(collection + suffix, payload(method, input));
    now.value = Date.now();
    selected.value = updated;
    editor.value = updated.status === 'draft' ? { item: updated } : undefined;
    reset();
    notice.value = message;
  } catch (failure) {
    if (failure instanceof ApiError && ['REVISION_CONFLICT', 'INVALID_STATUS_TRANSITION'].includes(failure.code)) {
      editor.value = undefined;
      selected.value = undefined;
      reset();
    }
    error.value = errorMessage(failure);
  } finally {
    working.value = false;
  }
}
</script>

<template>
  <section class="split-page" :class="{ 'with-side': selected }">
    <div class="split-main">
      <PageHeading title="站内公告">
        <button class="primary" @click="edit()"><Plus :size="16" aria-hidden="true" />新建公告</button>
      </PageHeading>
      <FilterToolbar>
        <div class="filters">
          <select v-model="status" name="status" aria-label="公告状态">
            <option value="">全部状态</option>
            <option v-for="(label, value) in labels" :key="value" :value="value">{{ label }}</option>
          </select>
          <button class="icon-button bordered" type="button" aria-label="刷新列表" title="刷新列表" :disabled="loading" @click="refresh"><RefreshCw :size="16" aria-hidden="true" /></button>
        </div>
      </FilterToolbar>
      <Feedback v-if="!editor" :error="error" :notice="notice" />
      <RecordTable label="公告列表" :loading="loading" sticky-actions>
          <table class="announcement-table">
            <thead><tr><th scope="col">标题</th><th scope="col">状态</th><th scope="col">生效时间</th><th scope="col">到期时间</th><th scope="col">操作</th></tr></thead>
            <tbody>
              <tr v-for="item in items" :key="item.id" :class="{ selected: selected?.id === item.id }">
                <td><button class="text-button row-title" @click="selected = item">{{ item.title }}</button></td>
                <td><span class="badge state-dot" :class="tones[display(item)]">{{ labels[display(item)] }}</span></td>
                <td class="date-cell">{{ dateLabel(item.startsAt) }}</td><td class="date-cell">{{ dateLabel(item.endsAt) }}</td>
                <td><div class="row-links">
                  <button class="text-button link" @click="selected = item">{{ item.status === 'draft' ? '预览' : '查看' }}</button>
                  <button v-if="item.status === 'draft'" class="text-button link" @click="edit(item)">编辑</button>
                  <button v-else-if="item.status === 'published'" class="text-button link" @click="edit(item)">撤回</button>
                </div></td>
              </tr>
            </tbody>
          </table>
        <template #footer>
          <ListState :loading="loading" :error="listError" :empty="!items.length" empty-text="没有匹配的公告" @retry="refresh" />
          <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="loading" @previous="previous" @next="next" />
        </template>
      </RecordTable>
    </div>

    <SidePanel v-if="selected && previewStatus" title="预览" @close="selected = undefined">
      <article class="announcement-preview">
        <h3>{{ selected.title }}</h3>
        <span class="badge state-dot" :class="tones[previewStatus]">{{ labels[previewStatus] }}</span>
        <div v-if="selected.startsAt || selected.endsAt" class="preview-dates">
          <div>生效时间 {{ dateLabel(selected.startsAt) }}</div>
          <div>到期时间 {{ dateLabel(selected.endsAt) }}</div>
        </div>
        <div class="announcement-body">{{ selected.body }}</div>
      </article>
      <template v-if="selected.status === 'draft' || selected.status === 'published'" #footer>
        <button v-if="selected.status === 'draft'" class="outline" @click="edit(selected)"><Pencil :size="15" aria-hidden="true" />编辑草稿</button>
        <button v-else class="danger" @click="edit(selected)"><RotateCcw :size="15" aria-hidden="true" />撤回公告</button>
      </template>
    </SidePanel>
    <AnnouncementEditor v-if="editor" :key="editor.item ? editor.item.id + ':' + editor.item.revision : 'new'"
      :item="editor.item" :busy="working" :error="error" :notice="notice"
      @close="editor = undefined; error = ''; notice = ''" @update="update" />
  </section>
</template>
