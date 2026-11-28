<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { KeyRound, LogIn, LogOut, Menu, ShieldAlert, X } from 'lucide-vue-next';
import Brand from './components/Brand.vue';
import Feedback from './components/Feedback.vue';
import { pages } from './router';
import { account, checking, expireSession, initializeSession, login, logout, redirecting, sessionError } from './session';
import { trackSessionActivity } from '../../session-activity';
import ChangePassword from './components/ChangePassword.vue';

const route = useRoute();
const router = useRouter();
const links = computed(() => pages.filter((page) => !page.ownerOnly || account.value?.role === 'owner'));
const menuOpen = ref(false);
const content = ref<HTMLElement>();
const changePassword = ref(false);
const selfService = import.meta.env.VITE_ACCOUNT_SELF_SERVICE === 'true';
const openLogin = () => login(location.pathname + location.search);
let stopTracking: (() => void) | undefined;
watch(account, (current) => {
  stopTracking?.();
  stopTracking = current ? trackSessionActivity(expireSession) : undefined;
});
onUnmounted(() => stopTracking?.());
watch(() => route.path, () => {
  menuOpen.value = false;
  changePassword.value = false;
  content.value?.scrollTo(0, 0);
});
onMounted(async () => {
  await initializeSession();
  if (account.value && route.path === '/') await router.replace('/accounts');
});
</script>

<template>
  <main v-if="!account" class="login-frame">
    <header class="login-brand"><Brand /></header>
    <section class="login-panel" aria-labelledby="login-title">
      <h1 id="login-title">登录</h1>
      <Feedback :error="sessionError" />
      <p v-if="checking || redirecting" role="status" class="muted">正在验证登录…</p>
      <button v-else class="primary login-button" :disabled="redirecting" @click="openLogin">
        <LogIn :size="17" />打开统一登录
      </button>
    </section>
  </main>
  <div v-else class="workspace">
    <aside class="sidebar" :class="{ 'menu-open': menuOpen }" @keydown.esc="menuOpen = false">
      <Brand />
      <button class="icon-button menu-toggle" type="button" :aria-label="menuOpen ? '关闭菜单' : '打开菜单'"
        :aria-expanded="menuOpen" aria-controls="admin-navigation" @click="menuOpen = !menuOpen">
        <X v-if="menuOpen" :size="20" /><Menu v-else :size="20" />
      </button>
      <nav id="admin-navigation" aria-label="管理后台">
        <span class="nav-label">管理后台</span>
        <RouterLink v-for="page in links" :key="page.path" :to="page.path" @click="menuOpen = false">
          <component :is="page.icon" :size="19" /><span>{{ page.label }}</span>
        </RouterLink>
      </nav>
      <div class="profile">
        <span class="profile-initial" aria-hidden="true">{{ (account.email ?? account.id).slice(0, 1).toUpperCase() }}</span>
        <div class="profile-text">
          <strong :title="account.email ?? account.id">{{ account.email ?? account.id }}</strong>
          <span>{{ account.role === 'owner' ? '所有者' : '运营管理员' }}</span>
        </div>
        <button v-if="selfService" class="icon-button" type="button" aria-label="修改密码" title="修改密码"
          @click="changePassword = true; menuOpen = false"><KeyRound :size="17" /></button>
        <button class="icon-button" aria-label="退出登录" title="退出登录" @click="logout"><LogOut :size="17" /></button>
      </div>
    </aside>
    <div class="work-area">
      <main ref="content" class="content">
        <Feedback :error="sessionError" />
        <ChangePassword v-if="changePassword" @close="changePassword = false" />
        <section v-else-if="route.meta.ownerOnly && account.role !== 'owner'" class="forbidden">
          <h1>{{ route.meta.label }}</h1>
          <p role="alert" class="feedback error"><ShieldAlert :size="18" />此页面仅所有者可访问。</p>
          <RouterLink class="button" to="/accounts">返回账号管理</RouterLink>
        </section>
        <RouterView v-else />
      </main>
    </div>
  </div>
</template>
