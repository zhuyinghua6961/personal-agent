<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { LogIn, LogOut, Menu, ShieldAlert, X } from 'lucide-vue-next';
import Brand from './components/Brand.vue';
import Feedback from './components/Feedback.vue';
import { pages } from './router';
import { account, checking, identityConfigured, initializeSession, login, logout, redirecting, sessionError } from './session';

const route = useRoute();
const router = useRouter();
const links = computed(() => pages.filter((page) => !page.ownerOnly || account.value?.role === 'owner'));
const menuOpen = ref(false);
const content = ref<HTMLElement>();
watch(() => route.path, () => {
  menuOpen.value = false;
  content.value?.scrollTo(0, 0);
});
onMounted(async () => {
  const destination = await initializeSession();
  if (destination || account.value && route.path === '/') await router.replace(destination ?? '/accounts');
});
</script>

<template>
  <main v-if="!account" class="login-frame">
    <section class="login-panel" aria-labelledby="login-title">
      <Brand login />
      <h1 id="login-title">登录</h1>
      <Feedback :error="sessionError" />
      <p v-if="checking || redirecting" role="status" class="muted">正在验证登录…</p>
      <button v-else class="primary login-button" :disabled="redirecting || !identityConfigured" @click="login(route.path)">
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
        <RouterLink v-for="page in links" :key="page.path" :to="page.path" @click="menuOpen = false">
          <component :is="page.icon" :size="19" /><span>{{ page.label }}</span>
        </RouterLink>
      </nav>
      <div class="profile">
        <div class="profile-text">
          <strong :title="account.email ?? account.id">{{ account.email ?? account.id }}</strong>
          <span>{{ account.role === 'owner' ? '所有者' : '运营管理员' }}</span>
        </div>
        <button class="icon-button" aria-label="退出登录" title="退出登录" @click="logout"><LogOut :size="17" /></button>
      </div>
    </aside>
    <div class="work-area">
      <main ref="content" class="content">
        <section v-if="route.meta.ownerOnly && account.role !== 'owner'" class="forbidden">
          <h1>{{ route.meta.label }}</h1>
          <p role="alert" class="feedback error"><ShieldAlert :size="18" />此页面仅所有者可访问。</p>
          <RouterLink class="button" to="/accounts">返回账号管理</RouterLink>
        </section>
        <RouterView v-else />
      </main>
    </div>
  </div>
</template>
