# 管理后台需求池前端任务

**第一阶段先提交可审阅的 UI 和 UE 设计稿，并等我明确确认。收到确认后，再进入第二阶段编写前端代码和联调。**

在 Personal Agent 的 Vue 管理后台设计「需求池」，路由为 `/admin/requirements`。所有者和运营管理员都能使用。目标是随手记需求、按需加入候选功能、一键记录交付。

## 第一阶段交付

- 提交可以直接查看的桌面和窄屏设计稿。展示默认「待处理」和「已完成」列表、新增及编辑弹窗、路线图候选多选弹窗。以后台现有视觉规范和组件为基础，标明浅色与深色下的关键状态。
- 给出操作流程或可点击原型，走通仅填标题保存、批量加入候选、补填或清空预计完成日期、标记完成，以及直接录入历史已交付功能。标清按钮位置、成功反馈、列表刷新、失败重试、键盘操作和关闭弹窗后焦点返回的位置。
- 设计稿覆盖加载、空列表、失败重试、提交中和编辑冲突。跨搜索与分页保留候选勾选，底部展示已选数量、取消和确认。说明窄屏内容如何滚动。

## 第二阶段实现范围

- 在管理后台增加「需求池」入口。默认展示「待处理」，可切换到「已完成」。列表可按标题搜索，切换状态或搜索词时从第一页开始。待处理日期为空时显示「未排期」，已完成记录缺少历史完成时间时显示「未记录」。
- 「新增需求」只要求标题，说明和预计完成日期选填。默认待处理。提供次要选择「已完成」，用来直接录入已经交付的旧功能，实际完成时间仍然选填。列表中的「标记完成」提交成功后更新当前页，完成时间由服务端记录。
- 「从路线图添加」打开候选多选弹窗，支持搜索、分页和一次确认加入。成功后更新候选与待处理列表。保存和导入时防止重复提交，失败时保留输入或勾选。
- 沿用 `frontend/admin-vue` 的导航、组件与请求封装。优先复用 `Modal.vue`、`PageHeading.vue`、`FilterToolbar.vue`、`RecordTable.vue`、`ListState.vue` 和 `Pager.vue`。实施后从实际后台入口验收桌面、窄屏、键盘、焦点恢复与失败重试。

## 已有后端接口

管理接口前缀为 `/v1/admin/requirements`，沿用同源会话。列表响应为 `{ items, nextCursor }`。条目字段为 `id`、`title`、`description`、`status`、`dueDate`、`completedAt`、`revision`、`createdAt` 和 `updatedAt`。说明及两个业务日期可为 `null`。预计完成日期用 `YYYY-MM-DD`，直接按日历日期显示。完成时间和系统时间使用 ISO 8601 时间戳。

| 方法与路径 | 契约 |
| --- | --- |
| `GET /v1/admin/requirements` | `status` 可传 `pending` 或 `completed`，默认 `pending`。支持 `q`、`limit` 和 `cursor`。 |
| `POST /v1/admin/requirements` | 传 `{ title }` 即可，标题上限 200，说明上限 4000。可传 `description`、`dueDate`、`status`。直接录入已完成时可传 `completedAt`。每次新建生成唯一的 `Idempotency-Key`，同一次提交重试沿用原键。首次保存返回 201，重试返回 200 和同一条记录。 |
| `PATCH /v1/admin/requirements/{id}` | 传当前 `revision`，至少附 `title`、`description`、`dueDate` 中的一项。用 `null` 清空说明或日期。遇到 409 `REVISION_CONFLICT` 时保留输入并提示重新加载当前记录。 |
| `PUT /v1/admin/requirements/{id}/completion` | 请求体留空。返回完成后的条目。重复提交安全。 |
| `GET /v1/admin/requirements/candidates` | 返回尚未加入的路线图候选，`status` 为 `candidate`。支持 `q`、`limit` 和 `cursor`。 |
| `POST /v1/admin/requirements/import` | 传 `{ candidateIds: string[] }`，每次最多 100 条。返回 `{ importedCount }`。其他管理员先一步加入的候选会被跳过，可以重新加载候选与待处理列表。 |
