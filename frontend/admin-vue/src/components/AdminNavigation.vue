<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { KeyRound, LogOut, Monitor, Moon, Sun } from 'lucide-vue-next';
import { getThemePreference, setThemePreference, subscribeTheme, type ThemePreference } from '../../../theme';
import type { AdminAccount } from '../api';
import { navGroups, type pages } from '../router';

const props = defineProps<{ links: typeof pages; account: AdminAccount; selfService: boolean; collapsed?: boolean }>();
defineEmits<{ password: []; logout: []; navigate: [path: string] }>();

const groupedLinks = computed(() =>
  navGroups
    .map((group) => ({
      ...group,
      items: props.links.filter((page) => page.group === group.id),
    }))
    .filter((group) => group.items.length > 0),
);

const theme = ref<ThemePreference>(getThemePreference());
let stopTheme: (() => void) | undefined;
onMounted(() => {
  stopTheme = subscribeTheme((next) => {
    theme.value = next;
  });
});
onUnmounted(() => stopTheme?.());

const themeOptions: ReadonlyArray<{ value: ThemePreference; label: string; icon: typeof Monitor }> = [
  { value: 'system', label: '跟随系统', icon: Monitor },
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
];

function cycleTheme() {
  const order: ThemePreference[] = ['system', 'light', 'dark'];
  const next = order[(order.indexOf(theme.value) + 1) % order.length];
  setThemePreference(next);
}

const currentThemeOption = computed(() => themeOptions.find((item) => item.value === theme.value) ?? themeOptions[0]);
</script>

<template>
  <nav class="admin-nav" aria-label="管理后台">
    <div v-for="group in groupedLinks" :key="group.id" class="nav-group">
      <span class="nav-label">{{ group.label }}</span>
      <RouterLink
        v-for="page in group.items"
        :key="page.path"
        :to="page.path"
        :class="{ 'router-link-active': page.path === '/billing' && $route.path === '/billing-reconciliation' }"
        :title="collapsed ? page.label : undefined"
        :aria-label="collapsed ? page.label : undefined"
        @click="$emit('navigate', page.path)"
      >
        <component :is="page.icon" :size="17" aria-hidden="true" />
        <span class="nav-item-text">{{ page.label }}</span>
      </RouterLink>
    </div>
  </nav>
  <div class="sidebar-footer">
    <div v-if="!collapsed" class="theme-switcher admin-theme-switcher" role="group" aria-label="外观主题">
      <button
        v-for="option in themeOptions"
        :key="option.value"
        type="button"
        :aria-pressed="theme === option.value"
        :title="option.label"
        :aria-label="`主题：${option.label}`"
        @click="setThemePreference(option.value)"
      >
        <component :is="option.icon" :size="14" aria-hidden="true" />
        <span>{{ option.label }}</span>
      </button>
    </div>
    <button
      v-else
      type="button"
      class="icon-button theme-cycle-button"
      :title="`切换主题（当前：${currentThemeOption.label}）`"
      :aria-label="`切换主题（当前：${currentThemeOption.label}）`"
      @click="cycleTheme"
    >
      <component :is="currentThemeOption.icon" :size="16" aria-hidden="true" />
    </button>
    <div class="profile">
      <span class="profile-initial" aria-hidden="true">{{ (account.email ?? account.id).slice(0, 1).toUpperCase() }}</span>
      <div class="profile-text">
        <strong :title="account.email ?? account.id">{{ account.email ?? account.id }}</strong>
        <span>{{ account.role === 'owner' ? '所有者' : '运营管理员' }}</span>
      </div>
      <button
        v-if="selfService"
        class="icon-button"
        type="button"
        aria-label="修改密码"
        title="修改密码"
        @click="$emit('password')"
      ><KeyRound :size="16" aria-hidden="true" /></button>
      <button
        class="icon-button"
        type="button"
        aria-label="退出登录"
        title="退出登录"
        @click="$emit('logout')"
      ><LogOut :size="16" aria-hidden="true" /></button>
    </div>
  </div>
</template>
