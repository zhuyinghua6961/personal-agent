<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ChevronRight, LogIn, LogOut, ShieldAlert, UserRound } from 'lucide-vue-next';
import Brand from './components/Brand.vue';
import Feedback from './components/Feedback.vue';
import { pages } from './router';
import { account, checking, identityConfigured, initializeSession, login, logout, redirecting, sessionError } from './session';

const route = useRoute();
const router = useRouter();
const links = computed(() => pages.filter((page) => !page.ownerOnly || account.value?.role === 'owner'));
onMounted(async () => {
  const destination = await initializeSession();
  if (destination) await router.replace(pages.some((page) => page.path === destination) ? destination : '/accounts');
});
</script>

<template>
  <main v-if="!account" class="login-frame">
    <section class="login-panel" aria-labelledby="login-title">
      <Brand login />
      <h1 id="login-title">管理后台登录</h1>
      <Feedback :error="sessionError" />
      <p v-if="checking" role="status" class="muted">正在验证登录…</p>
      <button v-else class="primary login-button" :disabled="redirecting || !identityConfigured" @click="login(route.path)">
        <LogIn :size="20" />{{ redirecting ? '正在跳转…' : '通过身份服务登录' }}
      </button>
    </section>
  </main>
  <div v-else class="workspace">
    <aside class="sidebar">
      <Brand />
      <nav aria-label="管理后台">
        <RouterLink v-for="page in links" :key="page.path" :to="page.path">
          <component :is="page.icon" :size="19" /><span>{{ page.label }}</span>
        </RouterLink>
      </nav>
      <div class="profile">
        <span class="profile-icon"><UserRound :size="18" /></span>
        <div class="profile-text">
          <strong :title="account.email ?? account.id">{{ account.email ?? account.id }}</strong>
          <span>{{ account.role === 'owner' ? '所有者' : '运营管理员' }}</span>
        </div>
        <button class="icon-button" aria-label="退出登录" title="退出登录" @click="logout"><LogOut :size="17" /></button>
      </div>
    </aside>
    <div class="work-area">
      <header class="topbar"><span>管理后台</span><ChevronRight :size="14" /><strong>{{ route.meta.label }}</strong></header>
      <main class="content">
        <section v-if="route.meta.ownerOnly && account.role !== 'owner'" class="forbidden">
          <h1>操作日志</h1>
          <p role="alert" class="feedback error"><ShieldAlert :size="18" />此页面仅所有者可访问。</p>
          <RouterLink class="button" to="/accounts">返回账号管理</RouterLink>
        </section>
        <RouterView v-else />
      </main>
    </div>
  </div>
</template>
