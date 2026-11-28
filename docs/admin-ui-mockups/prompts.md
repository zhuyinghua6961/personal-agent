# Personal Agent 管理后台 UI 提示词

模型 `gpt-image-2.6-sunburst`。五条提示词分别提交，每次生成一张 PNG，目标尺寸 `1536x1024`，单请求超时 300 秒。

## 后台登录

输出文件 `01-login.png`。

```text
Use case: ui-mockup. One high-fidelity desktop browser viewport for the Personal Agent admin console, landscape 1536 × 1024, edge-to-edge flat UI screenshot. Use a cool near-white canvas #F5F7FA, white surfaces, charcoal text #17212E, restrained cobalt #2458D3 for primary actions, muted green and amber for real states, 1px cool-gray borders, 6–8px radii, and almost no shadows. Professional operational tool, clear hierarchy and compact tables. Use Inter-like typography for Latin and a legible modern Simplified Chinese sans for Chinese. Headings about 28px and table text about 15–16px. Use concise labels and ordinary fictitious data only. Spell quoted labels exactly. No gradients, illustrations, glass effects, marketing copy, watermark, browser chrome, perspective, device frame, or surrounding poster margin. Draw the signed-out entry with a calm, near-white, edge-to-edge canvas and a single compact centered login panel, width about 400px. A small blue command-style icon and “Personal Agent”, then “管理后台登录”. One full-width cobalt button with a login icon and the exact text “通过身份服务登录”. Use intentional spacing around the usable control. No sidebar, password fields, dashboard, illustration, secondary button, or added copy.
```

## 账号管理

输出文件 `02-accounts.png`。

```text
Use case: ui-mockup. One high-fidelity desktop browser viewport for the Personal Agent admin console, landscape 1536 × 1024, edge-to-edge flat UI screenshot. Use a cool near-white canvas #F5F7FA, white surfaces, charcoal text #17212E, restrained cobalt #2458D3 for primary actions, muted green and amber for real states, 1px cool-gray borders, 6–8px radii, and almost no shadows. Professional operational tool, clear hierarchy and compact tables. Use Inter-like typography for Latin and a legible modern Simplified Chinese sans for Chinese. Headings about 28px and table text about 15–16px. Use concise labels and ordinary fictitious data only. Spell quoted labels exactly. No gradients, illustrations, glass effects, marketing copy, watermark, browser chrome, perspective, device frame, or surrounding poster margin. Use the same shell on every signed-in screen: white 224px left sidebar, small blue command-style icon and the wordmark “Personal Agent” at top, the labels “账号”, “模型配置”, “站内公告”, “操作日志” in that order, with Lucide-style icons and a pale cobalt active row; bottom identity “owner@example.test” and “所有者”. A compact white header and a comfortably inset main workspace. Keep large areas quiet, align the controls to the same grid, and use white table surfaces. Highlight “账号”. Main heading “账号管理” with primary action “邀请账号” on the right. Show a compact search field “搜索邮箱” and dropdown filters “角色” and “状态”. White data table with headings “邮箱”, “角色”, “状态”, “最近登录”, “操作”. Five believable example.test rows. Show “所有者”, “运营管理员”, “普通用户”, “正常” and “已停用” where appropriate. Put a small overflow icon in the last column and simple pagination below. Omit decorative metrics.
```

## 模型配置

输出文件 `03-models.png`。

```text
Use case: ui-mockup. One high-fidelity desktop browser viewport for the Personal Agent admin console, landscape 1536 × 1024, edge-to-edge flat UI screenshot. Use a cool near-white canvas #F5F7FA, white surfaces, charcoal text #17212E, restrained cobalt #2458D3 for primary actions, muted green and amber for real states, 1px cool-gray borders, 6–8px radii, and almost no shadows. Professional operational tool, clear hierarchy and compact tables. Use Inter-like typography for Latin and a legible modern Simplified Chinese sans for Chinese. Headings about 28px and table text about 15–16px. Use concise labels and ordinary fictitious data only. Spell quoted labels exactly. No gradients, illustrations, glass effects, marketing copy, watermark, browser chrome, perspective, device frame, or surrounding poster margin. Use the same shell on every signed-in screen: white 224px left sidebar, small blue command-style icon and the wordmark “Personal Agent” at top, the labels “账号”, “模型配置”, “站内公告”, “操作日志” in that order, with Lucide-style icons and a pale cobalt active row; bottom identity “owner@example.test” and “所有者”. A compact white header and a comfortably inset main workspace. Keep large areas quiet, align the controls to the same grid, and use white table surfaces. Highlight “模型配置”. Main heading “模型配置”. Header shows “当前版本 v12” and a right-aligned primary “发布配置”. Tabs “当前配置”, “草稿”, “发布历史” with “草稿” selected. Show an editable provider section for “OpenAI” with a compact provider selector including “通义千问”, fields “Base URL” and “API Key” showing “已配置” with a “更新密钥” action. A model table shows model identifiers “openai/gpt-4.1-mini” and “qwen/qwen-plus”, status, and “测试连接” actions. Keep actual values for credentials off the screen. Keep the draft and published states visibly distinct.
```

## 站内公告

输出文件 `04-announcements.png`。

```text
Use case: ui-mockup. One high-fidelity desktop browser viewport for the Personal Agent admin console, landscape 1536 × 1024, edge-to-edge flat UI screenshot. Use a cool near-white canvas #F5F7FA, white surfaces, charcoal text #17212E, restrained cobalt #2458D3 for primary actions, muted green and amber for real states, 1px cool-gray borders, 6–8px radii, and almost no shadows. Professional operational tool, clear hierarchy and compact tables. Use Inter-like typography for Latin and a legible modern Simplified Chinese sans for Chinese. Headings about 28px and table text about 15–16px. Use concise labels and ordinary fictitious data only. Spell quoted labels exactly. No gradients, illustrations, glass effects, marketing copy, watermark, browser chrome, perspective, device frame, or surrounding poster margin. Use the same shell on every signed-in screen: white 224px left sidebar, small blue command-style icon and the wordmark “Personal Agent” at top, the labels “账号”, “模型配置”, “站内公告”, “操作日志” in that order, with Lucide-style icons and a pale cobalt active row; bottom identity “owner@example.test” and “所有者”. A compact white header and a comfortably inset main workspace. Keep large areas quiet, align the controls to the same grid, and use white table surfaces. Highlight “站内公告”. Main heading “站内公告” with a cobalt “新建公告” button. Show filters “全部状态” and a white table whose headings are “标题”, “状态”, “生效时间”, “到期时间”, “操作”. Use four concise sample titles “例行维护通知”, “模型目录更新”, “服务恢复公告”, “春节值班安排” and show “草稿”, “待生效”, “生效中”, “已撤回” as compact status labels. Use an anchored right-side “预览” drawer, with a short sample notice and a clear close icon; the table and navigation remain visible. No charts.
```

## 操作日志

输出文件 `05-audit.png`。

```text
Use case: ui-mockup. One high-fidelity desktop browser viewport for the Personal Agent admin console, landscape 1536 × 1024, edge-to-edge flat UI screenshot. Use a cool near-white canvas #F5F7FA, white surfaces, charcoal text #17212E, restrained cobalt #2458D3 for primary actions, muted green and amber for real states, 1px cool-gray borders, 6–8px radii, and almost no shadows. Professional operational tool, clear hierarchy and compact tables. Use Inter-like typography for Latin and a legible modern Simplified Chinese sans for Chinese. Headings about 28px and table text about 15–16px. Use concise labels and ordinary fictitious data only. Spell quoted labels exactly. No gradients, illustrations, glass effects, marketing copy, watermark, browser chrome, perspective, device frame, or surrounding poster margin. Use the same shell on every signed-in screen: white 224px left sidebar, small blue command-style icon and the wordmark “Personal Agent” at top, the labels “账号”, “模型配置”, “站内公告”, “操作日志” in that order, with Lucide-style icons and a pale cobalt active row; bottom identity “owner@example.test” and “所有者”. A compact white header and a comfortably inset main workspace. Keep large areas quiet, align the controls to the same grid, and use white table surfaces. Highlight “操作日志”. Main heading “操作日志”. Toolbar with “操作者”, “操作类型”, “时间范围”. Table headers “时间”, “操作者”, “操作”, “目标”, “结果”. Show clean, plausible sample entries “发布模型配置”, “停用账号”, “发布公告”, “回滚模型配置”. One selected row opens a slim right-side details pane titled “操作详情” with “请求 ID” and “变更摘要”. Keep details short and do not include credentials, message content, charts, or invented telemetry.
```

