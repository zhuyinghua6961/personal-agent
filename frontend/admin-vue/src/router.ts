import { createRouter, createWebHistory } from 'vue-router';
import {
  Bot,
  CalendarClock,
  ClipboardList,
  Gauge,
  GitBranch,
  Layers3,
  Link2,
  Mail,
  Megaphone,
  Paperclip,
  ReceiptText,
  ScrollText,
  Smartphone,
  Ticket,
  UserRound,
  Wrench,
} from 'lucide-vue-next';
import Accounts from './pages/Accounts.vue';
import Announcements from './pages/Announcements.vue';
import AppRelease from './pages/AppRelease.vue';
import Requirements from './pages/Requirements.vue';
import ConversationTraces from './pages/ConversationTraces.vue';
import Audit from './pages/Audit.vue';
import Models from './pages/Models.vue';
import BuiltinTools from './pages/BuiltinTools.vue';
import MCPTemplates from './pages/MCPTemplates.vue';
import AgentCapacitySettings from './pages/AgentCapacitySettings.vue';
import EmailSkillSettings from './pages/EmailSkillSettings.vue';
import ModelMonitoring from './pages/ModelMonitoring.vue';
import ScheduledWork from './pages/ScheduledWork.vue';
import MailSettings from './pages/MailSettings.vue';
import ConversationAttachmentSettings from './pages/ConversationAttachmentSettings.vue';
import ConversationShareSettings from './pages/ConversationShareSettings.vue';
import PriceSync from './pages/billing/PriceSync.vue';
import BillingReconciliation from './pages/BillingReconciliation.vue';
import RedemptionCodes from './pages/RedemptionCodes.vue';

export type NavGroupId = 'account' | 'ai' | 'billing' | 'ops';

export const navGroups: ReadonlyArray<{ id: NavGroupId; label: string }> = [
  { id: 'account', label: '账号与内容' },
  { id: 'ai', label: 'AI 与能力' },
  { id: 'billing', label: '计费与财务' },
  { id: 'ops', label: '监控与运维' },
];

export const pages = [
  { path: '/accounts', label: '账号', icon: UserRound, group: 'account' as NavGroupId, component: Accounts, ownerOnly: false },
  { path: '/announcements', label: '站内公告', icon: Megaphone, group: 'account' as NavGroupId, component: Announcements, ownerOnly: false },
  { path: '/app-release', label: 'App 发版', icon: Smartphone, group: 'account' as NavGroupId, component: AppRelease, ownerOnly: true },
  { path: '/requirements', label: '需求池', icon: ClipboardList, group: 'account' as NavGroupId, component: Requirements, ownerOnly: false },
  { path: '/conversation-attachments', label: '会话附件', icon: Paperclip, group: 'account' as NavGroupId, component: ConversationAttachmentSettings, ownerOnly: true },
  { path: '/conversation-sharing', label: '会话分享', icon: Link2, group: 'account' as NavGroupId, component: ConversationShareSettings, ownerOnly: true },
  { path: '/models', label: '模型配置', icon: Layers3, group: 'ai' as NavGroupId, component: Models, ownerOnly: false },
  { path: '/builtin-tools', label: '内置能力', icon: Wrench, group: 'ai' as NavGroupId, component: BuiltinTools, ownerOnly: false },
  { path: '/agent-capacity', label: '子 Agent 上限', icon: Bot, group: 'ai' as NavGroupId, component: AgentCapacitySettings, ownerOnly: true },
  { path: '/email-skill-settings', label: '邮箱技能上限', icon: Mail, group: 'ai' as NavGroupId, component: EmailSkillSettings, ownerOnly: true },
  { path: '/mcp-templates', label: 'MCP 模板', icon: Wrench, group: 'ai' as NavGroupId, component: MCPTemplates, ownerOnly: true },
  { path: '/model-cache', label: '模型监测', icon: Gauge, group: 'ai' as NavGroupId, component: ModelMonitoring, ownerOnly: true },
  { path: '/redemption-codes', label: '兑换码', icon: Ticket, group: 'billing' as NavGroupId, component: RedemptionCodes, ownerOnly: true },
  { path: '/billing', label: '计费', icon: ReceiptText, group: 'billing' as NavGroupId, component: PriceSync, ownerOnly: true },
  { path: '/scheduled-work', label: '定时任务监控', icon: CalendarClock, group: 'ops' as NavGroupId, component: ScheduledWork, ownerOnly: true },
  { path: '/conversation-traces', label: '对话轨迹', icon: GitBranch, group: 'ops' as NavGroupId, component: ConversationTraces, ownerOnly: true },
  { path: '/audit', label: '操作日志', icon: ScrollText, group: 'ops' as NavGroupId, component: Audit, ownerOnly: true },
  { path: '/mail', label: '发件邮箱', icon: Mail, group: 'ops' as NavGroupId, component: MailSettings, ownerOnly: true },
];

export const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    ...pages.map(({ path, label, component, ownerOnly }) => ({ path, component, meta: { label, ownerOnly } })),
    { path: '/billing-reconciliation', component: BillingReconciliation, meta: { label: '计费对账', ownerOnly: true } },
    { path: '/', component: { render: () => null } },
    { path: '/:pathMatch(.*)*', redirect: '/accounts' },
  ],
});
