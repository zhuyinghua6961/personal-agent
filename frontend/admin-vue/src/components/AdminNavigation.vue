<script setup lang="ts">
import { KeyRound, LogOut } from 'lucide-vue-next';
import type { AdminAccount } from '../api';
import type { pages } from '../router';
defineProps<{ links: typeof pages; account: AdminAccount; selfService: boolean }>();
defineEmits<{ password: []; logout: []; navigate: [path: string] }>();
</script>

<template>
  <nav class="admin-nav" aria-label="管理后台">
    <span class="nav-label">管理后台</span>
    <RouterLink v-for="page in links" :key="page.path" :to="page.path" :class="{ 'router-link-active': page.path === '/billing' && $route.path === '/billing-reconciliation' }" @click="$emit('navigate', page.path)">
      <component :is="page.icon" :size="17" aria-hidden="true" /><span>{{ page.label }}</span>
    </RouterLink>
  </nav>
  <div class="profile">
    <span class="profile-initial" aria-hidden="true">{{ (account.email ?? account.id).slice(0, 1).toUpperCase() }}</span>
    <div class="profile-text">
      <strong :title="account.email ?? account.id">{{ account.email ?? account.id }}</strong>
      <span>{{ account.role === 'owner' ? '所有者' : '运营管理员' }}</span>
    </div>
    <button v-if="selfService" class="icon-button" type="button" aria-label="修改密码" title="修改密码"
      @click="$emit('password')"><KeyRound :size="16" aria-hidden="true" /></button>
    <button class="icon-button" type="button" aria-label="退出登录" title="退出登录" @click="$emit('logout')"><LogOut :size="16" aria-hidden="true" /></button>
  </div>
</template>
