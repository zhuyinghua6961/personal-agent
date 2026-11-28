import { createRouter, createWebHistory } from 'vue-router';
import { FileText, Layers3, Mail, Megaphone, UserRound } from 'lucide-vue-next';
import Accounts from './pages/Accounts.vue';
import Announcements from './pages/Announcements.vue';
import Audit from './pages/Audit.vue';
import Models from './pages/Models.vue';
import MailSettings from './pages/MailSettings.vue';
import { callbackPath, continuePath } from './session';
export const pages = [
  { path: '/accounts', label: '账号', icon: UserRound, component: Accounts, ownerOnly: false },
  { path: '/models', label: '模型配置', icon: Layers3, component: Models, ownerOnly: false },
  { path: '/announcements', label: '站内公告', icon: Megaphone, component: Announcements, ownerOnly: false },
  { path: '/audit', label: '操作日志', icon: FileText, component: Audit, ownerOnly: true },
  ...(import.meta.env.VITE_ACCOUNT_SELF_SERVICE === 'true'
    ? [{ path: '/mail', label: '发件邮箱', icon: Mail, component: MailSettings, ownerOnly: true }] : []),
];

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    ...pages.map(({ path, label, component, ownerOnly }) => ({ path, component, meta: { label, ownerOnly } })),
    { path: callbackPath, component: { render: () => null } },
    { path: continuePath, component: { render: () => null } },
    { path: '/', component: { render: () => null } },
    { path: '/:pathMatch(.*)*', redirect: '/accounts' },
  ],
});
