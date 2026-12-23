<script setup lang="ts">
import { onMounted, ref } from 'vue';
import Feedback from '../components/Feedback.vue';
import { errorMessage } from '../api';
import { api } from '../session';

type ConnectionCheck = {
  id: string;
  name: string;
  checkedAt: string | null;
  changedAt: string | null;
  error: string;
  missing: number;
};
type Status = { active: number; failed: number; items: ConnectionCheck[] };

const status = ref<Status>();
const loading = ref(false);
const error = ref('');
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

function formatTime(value: string | null) {
  return value ? date.format(new Date(value)) : '—';
}

async function load() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    status.value = await api<Status>('/v1/admin/mcp-catalog-refresh');
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    loading.value = false;
  }
}
onMounted(load);
</script>

<template>
  <section class="surface settings-panel" aria-labelledby="mcp-catalog-heading">
    <div class="section-heading">
      <h2 id="mcp-catalog-heading">工具清单巡检</h2>
      <button type="button" :aria-disabled="loading" @click="load">{{ loading ? '加载中…' : '刷新状态' }}</button>
    </div>
    <Feedback :error="error" />
    <p v-if="loading && !status" role="status">正在加载连接检查状态…</p>
    <template v-if="status">
      <p v-if="!status.active" class="muted">当前没有已启用的 MCP 连接。</p>
      <template v-else>
        <p class="muted">已启用 {{ status.active }} 个连接，{{ status.failed }} 个检查失败。检查失败的连接会自动重试。</p>
        <div class="table-scroll" tabindex="0" role="region" aria-label="MCP 连接检查列表">
          <table>
            <thead><tr><th>连接</th><th>上次检查</th><th>最近更新</th><th>检查结果</th></tr></thead>
            <tbody>
              <tr v-for="item in status.items" :key="item.id">
                <td>{{ item.name }}</td>
                <td>{{ formatTime(item.checkedAt) }}</td>
                <td>{{ formatTime(item.changedAt) }}</td>
                <td>{{ item.error || (!item.checkedAt ? '等待检查' : item.missing ? `${item.missing} 个已选工具当前不可用` : '检查通过') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="status.active > status.items.length" class="muted">显示 {{ status.items.length }} 个连接，失败项优先。</p>
      </template>
    </template>
  </section>
</template>

<style scoped>
table { min-inline-size: 34rem; }
.table-scroll { max-inline-size: 100%; overflow-x: auto; }
</style>
