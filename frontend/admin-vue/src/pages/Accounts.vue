<script setup lang="ts">
import FeatureSettings from '../components/FeatureSettings.vue';
import RecordTable from '../components/RecordTable.vue';
import FilterToolbar from '../components/FilterToolbar.vue';
import PageHeading from '../components/PageHeading.vue';
import { computed, ref } from 'vue';
import { Ellipsis, Search } from 'lucide-vue-next';
import { dateLabel } from '../api';
import { usePage } from '../paging';
import { account } from '../session';
import ListState from '../components/ListState.vue';
import Pager from '../components/Pager.vue';
import AccountDetail from './accounts/AccountDetail.vue';
import { accountPath, roleLabels, statusLabels, type Account } from './accounts/contracts';

const q = ref('');
const role = ref('');
const status = ref('');
const selected = ref<string>();
const owner = computed(() => account.value?.role === 'owner');
const { items, loading, error, number, hasPrevious, hasNext, previous, next, refresh, reset } = usePage<Account>(accountPath);

function filter() {
  const params = new URLSearchParams();
  if (q.value.trim()) params.set('q', q.value.trim());
  if (role.value) params.set('role', role.value);
  if (status.value) params.set('status', status.value);
  reset(params.toString());
}
</script>

<template>
  <section>
    <PageHeading title="账号管理" />
    <FeatureSettings v-if="owner" :features="['account_self_service']" />
    <FilterToolbar>
      <form class="filters account-filters" autocomplete="off" @submit.prevent="filter">
        <label class="search-field"><Search :size="18" aria-hidden="true" />
          <input v-model="q" name="q" type="search" spellcheck="false" aria-label="搜索邮箱或账号 ID" placeholder="搜索邮箱或账号 ID" maxlength="256" @search="filter">
        </label>
        <select v-model="role" name="role" aria-label="角色" @change="filter">
          <option value="">全部角色</option>
          <option v-for="(label, value) in roleLabels" :key="value" :value="value">{{ label }}</option>
        </select>
        <select v-model="status" name="status" aria-label="状态" @change="filter">
          <option value="">全部状态</option>
          <option v-for="(label, value) in statusLabels" :key="value" :value="value">{{ label }}</option>
        </select>
        <button class="primary" type="submit"><Search :size="15" aria-hidden="true" />查询</button>
      </form>
    </FilterToolbar>

    <RecordTable label="账号列表" :loading="loading" sticky-actions>
        <table class="account-table">
          <thead><tr><th scope="col">账号</th><th scope="col">角色</th><th scope="col">状态</th><th scope="col">最近登录</th><th scope="col" class="row-action">操作</th></tr></thead>
          <tbody>
            <tr v-for="item in items" :key="item.id">
              <td><button class="text-button row-title" @click="selected = item.id">{{ item.email ?? item.id }}</button></td>
              <td>{{ roleLabels[item.role] }}</td>
              <td><span class="badge state-dot" :class="item.status === 'active' ? 'green' : 'amber'">{{ statusLabels[item.status] }}</span></td>
              <td class="date-cell">{{ dateLabel(item.lastLoginAt) }}</td>
              <td class="row-action"><button class="icon-button" :aria-label="'查看 ' + (item.email ?? item.id) + ' 详情'" title="账号详情" @click="selected = item.id"><Ellipsis :size="19" aria-hidden="true" /></button></td>
            </tr>
          </tbody>
        </table>
      <template #footer>
        <ListState :loading="loading" :error="error" :empty="!items.length" empty-text="没有匹配的账号" @retry="refresh" />
        <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="loading" @previous="previous" @next="next" />
      </template>
    </RecordTable>
    <AccountDetail v-if="selected" :key="selected" :id="selected" :owner="owner" @close="selected = undefined" @updated="refresh" />
  </section>
</template>
