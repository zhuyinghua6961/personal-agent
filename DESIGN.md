---
name: Personal Agent
description: "类 OpenAI 极简高质感工作台视觉与交互规范（浅/暗双主题，用户端与管理端共用）"
colors:
  accent-light: "#0d0d0d"
  accent-dark: "#ffffff"
  ink-light: "#0d0d0d"
  ink-dark: "#ececec"
  secondary-light: "#5d5d5d"
  secondary-dark: "#a1a1aa"
  canvas-light: "#ffffff"
  canvas-dark: "#212121"
  admin-canvas-light: "#fafafa"
  admin-canvas-dark: "#121214"
  rail-light: "#f9f9f9"
  rail-dark: "#171717"
  surface-light: "#ffffff"
  surface-dark: "#2a2a2a"
  divider-light: "rgba(0, 0, 0, 0.08)"
  divider-dark: "rgba(255, 255, 255, 0.09)"
  control-border-light: "rgba(0, 0, 0, 0.14)"
  control-border-dark: "rgba(255, 255, 255, 0.15)"
  success-light: "#0d7a52"
  success-dark: "#34d399"
  warning-light: "#b45309"
  warning-dark: "#fbbf24"
  danger-light: "#dc2626"
  danger-dark: "#f87171"
typography:
  sans: '-apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
  mono: '"JetBrains Mono", "SFMono-Regular", ui-monospace, Menlo, Consolas, monospace'
rounded:
  xs: "6px"
  control: "8px"
  panel: "12px"
  dialog: "16px"
  composer: "24px"
  pill: "9999px"
motion:
  ease-out: "cubic-bezier(0.23, 1, 0.32, 1)"
  ease-drawer: "cubic-bezier(0.32, 0.72, 0, 1)"
---

# Personal Agent 设计规范（OpenAI Minimalist）

## Overview

采用极简中性黑白灰高质感工作台风格：用户端对标 ChatGPT Web（画布至上、低噪音、悬浮 24px 胶囊输入框与无框助手回答），管理端对标 OpenAI Platform Console（分组可折叠侧栏、柔和细描边卡片、等宽数字表格与分层 KPI）。全面支持跟随系统的浅色/暗色双主题。

## Colors & Surfaces

- **中性基底（60/30/10）**：大面积采用纯净白/浅灰（暗色为炭黑 `#121214`/`#212121`），主按钮与品牌标识使用高对比石墨黑（浅色 `#0d0d0d` 白字、暗色 `#ffffff` 黑字），避免高饱和装饰色与沉重实色框。
- **透明细边界**：分割线与控件描边使用低透明 `rgba` 随表面融合，仅在 hover / focus 时加深轮廓。
- **语义状态色**：仅用于状态徽章、在线圆点、警示与错误（成功绿、待定琥珀、危险红），以低饱和柔色胶囊底 + 6px 状态圆点呈现。

## Typography & Icons

- 根部开启 `-webkit-font-smoothing: antialiased`，大标题微收字距 `-0.02em`，数字、时间、金额与指标列统一 `font-variant-numeric: tabular-nums`。
- 全站统一使用 Lucide 线性图标，收敛为 3 档尺寸：`14px`（徽章/内联）、`16px`（按钮/输入框/导航）、`20px`（页面/卡片/空状态），统一 `stroke-width: 1.75`。

## Motion & Accessibility

- 常规交互过渡控制在 `120–240ms`，使用自定义 `--ease-out` 与 `--ease-drawer` 曲线；按钮按压提供 `scale(0.97)` 触感；弹窗与 Popover 采用 `@starting-style` + `scale(0.96)` 平滑进场。
- 始终保留 `2px solid` 的 `:focus-visible` 焦点轮廓、键盘焦点归还与 `prefers-reduced-motion` 降级。
- 共享令牌与组件基座定义在 `frontend/workspace.css`、`frontend/theme.ts`、`frontend/dialog.ts` 与 `frontend/toast.ts`。
