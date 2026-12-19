<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowLeft, LogIn, Menu, PanelLeftClose, PanelLeftOpen, ShieldAlert, X } from 'lucide-vue-next';
import Brand from './components/Brand.vue';
import AdminNavigation from './components/AdminNavigation.vue';
import Feedback from './components/Feedback.vue';
import { pages } from './router';
import { account, checking, expireSession, initializeSession, login, logout, redirecting, sessionError } from './session';
import { trackSessionActivity } from '../../session-activity';
import ChangePassword from './components/ChangePassword.vue';

const SIDEBAR_COLLAPSED_KEY = 'personal-agent:admin-sidebar-collapsed';

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

const route = useRoute();
const router = useRouter();
const links = computed(() => pages.filter((page) =>
  (!page.ownerOnly || account.value?.role === 'owner') &&
  (page.path !== '/redemption-codes' || account.value?.billing?.redemption) &&
  (page.path !== '/mail' || account.value?.mailAvailable)));
const menuOpen = ref(false);
const sidebarCollapsed = ref(readSidebarCollapsed());
const content = ref<HTMLElement>();
const mobileNav = ref<HTMLDialogElement>();
const navToggle = ref<HTMLButtonElement>();
const mobile = matchMedia('(max-width: 720px)');

function toggleSidebar() {
  sidebarCollapsed.value = !sidebarCollapsed.value;
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed.value ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

function closeNavigation(restore = true) {
  menuOpen.value = false;
  mobileNav.value?.close();
  if (restore && mobile.matches) navToggle.value?.focus();
}
function openNavigation() {
  menuOpen.value = true;
  mobileNav.value?.showModal();
}
function updateViewport() {
  if (!mobile.matches) closeNavigation(false);
}
function openPassword() {
  closeNavigation(false);
  changePassword.value = true;
  void nextTick(() => content.value?.querySelector<HTMLElement>('h1')?.focus());
}
function closePassword() {
  changePassword.value = false;
  void nextTick(() => content.value?.focus());
}
const changePassword = ref(false);
const selfService = computed(() => account.value?.selfServiceEnabled === true);
const openLogin = () => login(location.pathname + location.search);
let stopTracking: (() => void) | undefined;
watch(account, (current) => {
  stopTracking?.();
  stopTracking = current ? trackSessionActivity(expireSession) : undefined;
});
onUnmounted(() => {
  stopTracking?.();
  mobile.removeEventListener('change', updateViewport);
});
watch(() => route.path, () => {
  const focusContent = menuOpen.value || changePassword.value;
  closeNavigation(false);
  changePassword.value = false;
  content.value?.scrollTo(0, 0);
  if (focusContent) void nextTick(() => content.value?.focus());
});
watch(() => route.hash, async (hash) => {
  await nextTick();
  if (hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
});
onMounted(async () => {
  mobile.addEventListener('change', updateViewport);
  await initializeSession();
  if (account.value && route.path === '/') await router.replace('/accounts');
});
</script>

<template>
  <main v-if="!account" class="login-frame">
    <section class="login-panel" aria-labelledby="login-title">
      <Brand />
      <div class="login-heading">
        <h1 id="login-title">登录管理后台</h1>
        <p class="muted">使用所有者或运营管理员账号进入控制中心</p>
      </div>
      <Feedback :error="sessionError" />
      <p v-if="checking || redirecting" role="status" class="muted">正在验证登录…</p>
      <button v-else class="primary login-button" :disabled="redirecting" @click="openLogin">
        <LogIn :size="17" aria-hidden="true" />打开统一登录
      </button>
    </section>
  </main>
  <div v-else class="workspace" :class="{ 'sidebar-collapsed': sidebarCollapsed }">
    <a class="skip-link" href="#admin-main">跳到管理内容</a>
    <header class="mobile-bar">
      <Brand />
      <button ref="navToggle" type="button" class="icon-button" aria-label="打开菜单" aria-haspopup="dialog"
        :aria-expanded="menuOpen" aria-controls="admin-drawer" @click="openNavigation"><Menu :size="20" aria-hidden="true" /></button>
    </header>
    <aside class="sidebar">
      <div class="sidebar-top">
        <Brand />
        <button
          type="button"
          class="icon-button sidebar-collapse-btn"
          :aria-label="sidebarCollapsed ? '展开导航栏' : '收起导航栏'"
          :title="sidebarCollapsed ? '展开导航栏' : '收起导航栏'"
          :aria-expanded="!sidebarCollapsed"
          @click="toggleSidebar"
        >
          <PanelLeftOpen v-if="sidebarCollapsed" :size="17" aria-hidden="true" />
          <PanelLeftClose v-else :size="17" aria-hidden="true" />
        </button>
      </div>
      <AdminNavigation
        :links="links"
        :account="account"
        :self-service="selfService"
        :collapsed="sidebarCollapsed"
        @password="openPassword"
        @logout="logout"
      />
    </aside>
    <dialog id="admin-drawer" ref="mobileNav" class="navigation-drawer" aria-label="管理导航"
      @cancel.prevent="closeNavigation()" @click.self="closeNavigation()">
      <div class="navigation-sheet">
        <header class="panel-header"><Brand />
          <button type="button" aria-label="关闭菜单" class="icon-button" autofocus @click="closeNavigation()"><X :size="20" aria-hidden="true" /></button>
        </header>
        <AdminNavigation :links="links" :account="account" :self-service="selfService" @password="openPassword" @logout="logout"
          @navigate="route.path === $event && closeNavigation()" />
      </div>
    </dialog>
    <div class="work-area">
      <div id="admin-actions" class="work-actions"></div>
      <main id="admin-main" ref="content" class="content" tabindex="-1">
        <Feedback :error="sessionError" />
        <ChangePassword v-if="changePassword" @close="closePassword" />
        <section v-else-if="route.meta.ownerOnly && account.role !== 'owner'" class="forbidden">
          <h1>{{ route.meta.label }}</h1>
          <p role="alert" class="feedback error"><ShieldAlert :size="18" aria-hidden="true" />此页面仅所有者可访问。</p>
          <RouterLink class="button" to="/accounts"><ArrowLeft :size="15" aria-hidden="true" />返回账号管理</RouterLink>
        </section>
        <RouterView v-else />
      </main>
    </div>
  </div>
</template>
