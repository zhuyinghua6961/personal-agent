---
name: Personal Agent
description: "账号入口、对话和管理后台共用的工作台视觉规范"
colors:
  accent: "#414b93"
  accent-hover: "#303975"
  accent-soft: "#e7eafa"
  ink: "#242940"
  secondary: "#555f76"
  paper: "#fff"
  canvas: "#f8f9fc"
  rail: "#eef0f8"
  divider: "#dce0ec"
  control-border: "#afb7cc"
  focus-ring: "#505db0"
  danger-ink: "#912e43"
  danger-surface: "#fff1f3"
  success-ink: "#286549"
  success-surface: "#edf7f0"
typography:
  display:
    fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "28px"
    fontWeight: 700
    lineHeight: 1.2
  headline:
    fontSize: "26px"
    fontWeight: 700
    lineHeight: 1.2
  title:
    fontSize: "16px"
    fontWeight: 700
    lineHeight: 1.35
  body:
    fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  message:
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.7
  label:
    fontSize: "12px"
    fontWeight: 650
    lineHeight: 1.5
rounded:
  control: "7px"
  panel: "13px"
  composer: "14px"
  attachment: "5px"
spacing:
  label-gap: "6px"
  control-gap: "10px"
  panel-inset: "16px"
  section-gap: "20px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.paper}"
    rounded: "{rounded.control}"
    padding: "6px 13px"
    height: "36px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  button-secondary:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "6px 13px"
    height: "36px"
  button-secondary-hover:
    backgroundColor: "{colors.rail}"
  input:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "7px 10px"
    height: "36px"
  nav-link:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "6px 9px"
    height: "38px"
  nav-link-selected:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.accent-hover}"
  attachment:
    backgroundColor: "transparent"
    textColor: "{colors.accent}"
    rounded: "{rounded.attachment}"
    padding: "3px 7px"
  record-panel:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
  composer:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.composer}"
---

# Personal Agent 设计规范

## Overview

白色工作区承载表单、回答和记录。浅靛灰侧栏保留当前位置，深靛色标出主要操作和当前选项。登录品牌、聊天侧栏和助手回复共用同一个折角标记。

## Colors

- 深靛（`accent`）用于主按钮、品牌标记和聊天附件链接。加深靛色（`accent-hover`）用于主按钮悬停和选中项文字。浅靛（`accent-soft`）用于当前导航、选中的表格行和已开启的切换项。
- 墨蓝（`ink`）用于正文，靛灰（`secondary`）用于时间、说明和占位文字。白色（`paper`）用于工作面，浅灰白（`canvas`）用于底层背景，浅靛灰（`rail`）用于导航、表头和用户消息。
- 弱边框（`divider`）分隔内容，清晰边线（`control-border`）界定输入框和普通按钮。键盘焦点使用焦点靛色（`focus-ring`），轮廓宽度和偏移均为 2 px。
- 错误用红色文字和浅红背景，成功用绿色文字和浅绿背景。记录状态与连接状态使用圆点和文字。

## Typography

中文和拉丁正文沿用平台无衬线字体栈。默认正文为 14 px、1.5 倍行高，聊天消息增至 15 px、1.7 倍行高。登录标题为 28 px，管理页标题为 26 px，管理分区标题为 16 px。导航项通常为 13 px，状态说明为 12 px。管理表格日期与草稿状态启用等宽数字，模型标识等技术值可沿用现有等宽字体。

## Layout

- 登录使用居中的单列容器，最大宽度 416 px，桌面内边距 30 px。表单标签与字段的间距为 6 px，登录提交按钮和用户端账户字段至少高 44 px。
- 聊天的消息、输入框和公告共用最大 780 px 的阅读列。消息区独立滚动，输入框留在主栏底部。920 px 及以下，历史和文件侧栏变为左右抽屉。600 px 及以下，阅读列左右留白从 22 px 缩至 12 px。
- 管理端采用左侧导航和可滚动的主工作区。桌面导航栏宽 210 px，内容区最大宽 1440 px。1030 px 及以下，记录详情切换为右侧抽屉。720 px 及以下，导航切换成由页首触发的抽屉。
- 管理表格在自己的容器里滚动，表头固定在顶端。配置表中需要随横向滚动保留的操作固定在右侧。

## Elevation & Depth

常驻区域用背景色和 1 px 分隔线界定。账户菜单、窄屏聊天抽屉和管理对话框复用浮层阴影 `0 12px 36px #222b4d25`。管理端固定详情抽屉使用向左投射的阴影，模态层使用半透明墨蓝遮罩。管理端加载图标按 900 ms 匀速转动，并遵循减少动态效果的系统设置。

## Shapes

控件用 7 px 圆角，登录和管理面板用 13 px，聊天输入框用 14 px。品牌标记的左下角收紧，用户消息的右下角收紧。头像和状态圆点用圆形，贴边的管理抽屉保留直角。

## Components

- **按钮和输入框。** 常规控件至少高 36 px。主按钮用深靛底和白字，悬停时加深。普通按钮沿用白底和清晰边线，悬停时用浅靛灰。输入框使用同一套边线、圆角和焦点轮廓。
- **导航。** 管理导航和聊天历史采用紧凑的文本行。当前项用浅靛底、深靛文字和更高字重。长名称在窄栏内截断，行级操作保留独立控件。
- **记录和状态。** 浅靛灰表头、细分隔线和统一的日期数字便于逐行比较。列表用浅底显示悬停状态，用浅靛显示当前选中行。行内状态文字可配同色圆点。
- **消息和附件。** 助手正文在白底阅读列中展开，用户消息靠右。附件链接用细边线和小圆角。输入框下沿排列模型、附件及网络开关，发送按钮靠右。

## Do's and Don'ts

- 两个前端的共用颜色、圆角和焦点样式沿用 `frontend/workspace.css`。
- 用圆点辅助状态文字，保留控件的键盘焦点轮廓。
- 让长表格在表格区内滚动，保持表头与固定操作可见。
