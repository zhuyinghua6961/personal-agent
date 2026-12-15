# 原生 Android 应用：后端改造与分阶段实施计划

基线为 `origin/dev` 的 `2dec8e7`（分支 `mobile-dev`）。本文基于 [原生 Android 架构设计与功能模块拆分](./android-app-module-breakdown.md)，采用**「Android 配置文件直连后端 + 后端物理隔离新增移动端 Token 鉴权」**方案，排出 7 个渐进阶段（Phase 0–Phase 6）的实施顺序、PR 拆分策略、验收标准与风险预案。

---

## 1. 实施总原则

1. **Web 端零影响、零改动**：不修改 `frontend/user`、`frontend/admin-vue` 以及后端所有既有业务/管理/Web Cookie 逻辑；移动端鉴权走完全独立的新端点与 Redis 键前缀，且仅对「无会话 Cookie + 显式携带合法移动端 Bearer + 非 `/v1/admin/*`」生效。
2. **配置文件连后端，轻量起步**：`API_BASE_URL` 与 `SELF_SERVICE_ENABLED` 通过 Android Gradle `local.properties` / `BuildConfig` 注入，不开发服务器引导页，不给后端加配置发现接口，打开 App 直达登录/聊天。
3. **主题与计费前置，不留技术债**：
   - 新版 `DESIGN.md` 的**浅/暗/跟随系统三态主题**在 Phase 2 一步到位；
   - 主干默认开启 Token 计费，Phase 3 核心聊天 MVP 阶段即落地 **`billingQuoteVersion` 透传、`409 BILLING_PRICE_CHANGED` 自动刷新报价与 `billing.updated` SSE 事件**。
4. **先后端小 PR，后竖切原生 MVP，再按单模块单 PR 横扩**：每个核心纯 Kotlin 模块与后端鉴权均配套自动化单元测试。

---

## 2. 阶段依赖与路线总览

```mermaid
flowchart LR
  P0["Phase 0\n契约冻结与基线"] --> P1["Phase 1\nbackend-go 隔离新增移动端 Token 鉴权"]
  P1 --> P2["Phase 2\nAndroid 骨架/配置文件/三态主题/登录"]
  P2 --> P3["Phase 3\n核心聊天 MVP 闭环\n(15种SSE/报价/Markdown/澄清)"]
  P3 --> P4["Phase 4\n多模态、文档与表格转换闭环\n(附件/原生ASR/定位下载/草案卡)"]
  P4 --> P5["Phase 5\n钱包计费与生态模块\n(计费/分享/技能/任务/资料QQ公告)"]
  P5 --> P6["Phase 6\n离线缓存、平板适配与发版"]
```

| 阶段 | 核心目标 | 主要涉及目录 | 建议 PR 粒度 | 阶段里程碑 |
| --- | --- | --- | --- | --- |
| **Phase 0** | 冻结移动端鉴权契约、15 种 SSE 模型与 Gradle 配置约定 | `docs/` | 1 PR（本文档基线） | 架构、视觉规范与接口边界定稿 |
| **Phase 1** | 隔离新增 `/v1/mobile/session/*` Bearer/Refresh 体系（0 迁移、0 业务改动） | `backend-go/` | 1 PR | Go 单测与 Web CSRF 隔离测试全通，Web 零回归 |
| **Phase 2** | 建好 `android/` 多模块骨架、`BuildConfig` 配置、OpenAI 三态主题、分层超时网络与 F1 登录/自助账号 | `android/core/*`, `android/feature/auth` | 2 PR | App 启动直达登录、验证码登录、无感刷新 Token、三态外观生效 |
| **Phase 3** | 完成 F2 搜索/分桶会话抽屉、F3 核心聊天（含引导卡/报价/高亮/澄清）、F4 悬浮胶囊输入栏与 15 种 SSE 同步 | `android/core/ui`, `android/feature/{conversations,chat,composer}` | 2–3 PR | **原生 MVP Debug APK**：在默认计费部署下完整日常流式对话与跨设备同步 |
| **Phase 4** | 补全附件芯片上传、原生 `AudioRecord` 语音 ASR、F5 文档定位/网页快照/下载与 `TransformDraftCard` 表格转换 | `android/feature/{composer,documents,chat}`, `android/core/storage` | 2 PR | 多模态、文档溯源、表格转换确认与成品下载闭环可用 |
| **Phase 5** | 按序交付 F6 钱包与账单 → F7 分享 → F8 技能 → F9 定时任务 → F10 资料/偏好/QQ/公告 | `android/feature/{billing,sharing,skills,tasks,profile}` | 5 PR（每模块 1 PR） | 用户端 10 个业务域与新版 Web 100% 功能对齐 |
| **Phase 6** | 可选 Room 离线缓存、App Links（含账单直达会话）、大屏双/三栏布局、R8 混淆与发版 CI | `android/app`, `android/core/storage`, `.github/workflows/` | 1–2 PR | **可发布 Release APK / AAB（v1.0）** |

---

## 3. 分阶段详细实施顺序

### Phase 0：契约冻结与工程基线

1. **冻结服务端增量契约**：确认 `/v1/mobile/session/{challenge,login,refresh,logout}`、`/v1/mobile/account/{register,reset}/{code,confirm}` 字段、错误码与默认 TTL（`MOBILE_ACCESS_TTL=1h`、`MOBILE_REFRESH_TTL=30d`）。
2. **确认 Android 构建配置约定**：`minSdk = 26`、`targetSdk = 35`、Kotlin 2.x、`local.properties`（提供 `local.properties.example`）配置 `API_BASE_URL` 与 `SELF_SERVICE_ENABLED`。
3. **建立验证护栏**：确认 `cd backend-go && go test ./...` 及既有 Web 回归脚本可用。

**退出标准**：两份设计文档定稿并提交到 `mobile-dev`。

---

### Phase 1：`backend-go` 隔离新增移动端 Token 鉴权（最先实施）

> **0 数据库迁移、0 业务接口改动、0 Web 前端改动**；严格遵循 [`AGENTS.md`](../AGENTS.md) 超时与职责规范。

1. **Step 1.1 · 新增移动端会话模块 `backend-go/internal/backend/mobile_auth.go`**
   - 注册独立路由：
     - `POST /v1/mobile/session/challenge`（复用 `a.challenge`，按 IP 限流）
     - `POST /v1/mobile/session/login`（复用验证码、密码校验与限流，签发 `accessToken` + `refreshToken` 及过期时间，返回角色目标 `path`）
     - `POST /v1/mobile/session/refresh`（执行单次滑动轮换；检测到旧 `refreshToken` 重放时吊销整条设备 `familyId` 令牌链；复查 `accounts.status='active'` 与 `session_epoch`）
     - `POST /v1/mobile/session/logout`（支持凭 Bearer 或 `refreshToken` 删除整条设备令牌链，返回 `204`）
     - 若 `s.self != nil`，额外挂载 `POST /v1/mobile/account/{register,reset}/{code,confirm}`（直接复用现有自助账号处理函数）。
   - Redis 键使用独立命名空间（`personal-agent:mobile-access:*`、`personal-agent:mobile-refresh:*`、`personal-agent:mobile-family:*`），与 Web 的 `session:` 彻底隔离。
   - 新增可选环境变量 `MOBILE_ACCESS_TTL`（默认 `1h`）、`MOBILE_REFRESH_TTL`（默认 `30d`），校验合法区间。
2. **Step 1.2 · 在 [`http.go`](../backend-go/internal/backend/http.go) 与 [`auth.go`](../backend-go/internal/backend/auth.go) 接入互斥鉴权分支**
   - 请求命中 `/v1/` 且不属于公开分享路由时：
     - 移动端公开端点（`/v1/mobile/session/{challenge,login,refresh,logout}` 与启用自助时的 `/v1/mobile/account/{register,reset}/*`）仅校验宿主请求合法性，不要求浏览器 `Origin` 头；
     - 其余 `/v1/` 请求中，**仅当请求不含 `__Host-personal_agent` Cookie、携带 `Authorization: Bearer <token>`、且路径不属于 `/v1/admin` 或 `/v1/admin/`** 时，走移动端 Bearer 鉴权（跳过 `checkOrigin`）；
     - 其余一切请求（包括所有浏览器 Cookie 请求及全部 `/v1/admin/*` 接口）**100% 沿用原 `checkOrigin()` + Cookie 鉴权**。
   - `monitorStream`（SSE 长连每秒复查）支持 Bearer 令牌，确保账号停用或改密时移动端 SSE 秒级断开。
   - 核查 [`deploy/docker/nginx/personal-agent.conf.template`](../deploy/docker/nginx/personal-agent.conf.template) 确认 `location /v1/` 已自动代理全部 `/v1/mobile/*`（无需修改 Nginx）。
3. **Step 1.3 · 补齐后端单元与 Web 安全隔离测试 `mobile_auth_test.go`**
   - 覆盖：移动端验证码登录、Bearer 访问 `/v1/me` / 会话 / 计费报价（含 `billingQuoteVersion` 与 `409 BILLING_PRICE_CHANGED`）、SSE 流式推送与账号停用秒级断连、Refresh Token 滑动轮换、Refresh 重放整链吊销、改密递增 `session_epoch` 立即失效、移动端登出清理；
   - **强制安全回归断言**：
     - 浏览器 Cookie 请求缺 `Origin` 或跨源依旧返回 `403 INVALID_ORIGIN`；
     - 移动端 Bearer 访问 `/v1/admin/*` 被拒绝（不开放管理端 Bearer）；
     - 同时携带 Cookie + Bearer 的异常请求仍按浏览器路径强制走 `checkOrigin()`。

**退出标准**：`cd backend-go && go test ./...` 全部通过；Web 端登录与安全回归零破坏。

---

### Phase 2：Android 多模块骨架、配置接入、OpenAI 三态主题与登录闭环

1. **Step 2.1 · 初始化 `android/` Gradle 多模块工程与配置文件接入**
   - 建立 `settings.gradle.kts`、`gradle/libs.versions.toml`、`local.properties.example`（配置 `API_BASE_URL` 与 `SELF_SERVICE_ENABLED`）、`:app`、6 个 `:core:*` 与 10 个 `:feature:*` 骨架。
   - `:app` 通过 `BuildConfig` 暴露 `AppConfig`（Debug 构建可选支持 `dev`/`prod` flavor 便于本地联调）。
2. **Step 2.2 · 一步到位落地新版 `DESIGN.md` 设计系统（`:core:designsystem`）**
   - OpenAI Minimalist 浅/暗双色板 + 低透明 `rgba` 细描边 + 圆角/动效令牌；
   - `ThemePreference (SYSTEM / LIGHT / DARK)` 持久化至 DataStore，并在 `MainActivity` 动态同步 Edge-to-Edge 状态栏/导航栏图标反色；
   - 通用组件：`BrandMark`（气泡双眼线性 SVG）、`PaButton`（按压 `scale(0.97)`）、`SelectPill`、`ConnectionDot`、`PaSnackbarHost`、`ConfirmDialog`。
3. **Step 2.3 · 实现核心底座（`:core:model`、`:core:network`、`:core:auth`、`:core:storage` 基础版）与 F1 认证（`:feature:auth`）**
   - 按 [`defaults.env`](../backend-go/internal/timeouts/defaults.env) 分层配置 `OkHttpClient`（常规 30s / 上传 130s / ASR 310s / SSE 读超时 0）；
   - 实现 `BearerAuthInterceptor`、`TokenRefreshAuthenticator`（全局 `Mutex` 串行刷新防并发雪崩）、`IdempotencyKeyGenerator`、Keystore 加密 `TokenVault`；
   - 落地登录页（Base64 PNG 6 位验证码原生解码刷新、显隐密码；管理员返回 `/admin/...` 时提示并用 Chrome Custom Tabs 打开 Web 管理端）与账号自助页（按 `SELF_SERVICE_ENABLED` 显隐注册/找回/改密）。

**退出标准**：真机/模拟器安装 Debug APK，直达登录页 → 三态外观切换 → 验证码登录 → 冷启免重登 → AccessToken 过期自动无感刷新 → 后端停用账号即时跳回登录页。

---

### Phase 3：核心聊天 MVP 闭环（第一个可日常使用的原生版本）

1. **Step 3.1 · 15 种 SSE 同步引擎（`:core:network`）与 F2 会话抽屉（`:feature:conversations`）**
   - 实现 `RealtimeSyncEngine`（`okhttp-sse`）：完整消费 **15 种业务事件**（含 `billing.updated` 与 `TransformDraft` 终态字段）+ `410`/`CURSOR_EXPIRED` 全量补偿；指数退避重连 + 网络/前后台生命周期联动；补齐对齐 [`conversations.ts`](../frontend/user/src/conversations.ts) 的 JVM 单元测试。
   - 左侧会话抽屉：新建对话、功能入口（定时任务按 `scheduledTasksEnabled` 显隐、技能市场、QQ 会话）、**顶部实时搜索框**、分组展示「置顶」+ **「今天 / 近 7 天 / 更早」时间分桶** + 折叠「已归档 (N)」、重命名（含 AI 参考标题）、置顶、归档 + Snackbar 提示。
2. **Step 3.2 · 原生 Markdown 高亮渲染（`:core:ui`）与 F3 核心聊天（`:feature:chat`）**
   - `MarkdownContent`：GFM 标题/列表/引用/表格横滑/代码块头栏复制；**流式生成期间纯文本、终态后异步执行 12 语种语法高亮**。
   - 空对话 4 张场景快捷引导卡、消息流粘底 + 回到底部 FAB、未读曝光自动上报已读、`TurnProcess` 执行轴、`ContextUsage` 上下文用量环与详情 Sheet、`ClarificationPanel` 结构化多轮澄清弹窗、助手操作栏（复制回复/导出/重试/预留查看账单按钮）、顶栏同步点与公告未读红点。
3. **Step 3.3 · F4 悬浮胶囊输入栏基础版（`:feature:composer` 第一部分）**
   - **24dp 悬浮胶囊输入栏** + 圆形 `ArrowUp` 发送/停止钮 + `/skills` 快捷联想；
   - 模型/思考模式/推理强度选择 BottomSheet（展示 `billingQuote` 报价）；
   - **提交对话/轮次必带 `billingQuoteVersion` 与 `Idempotency-Key`**，捕获 `409 BILLING_PRICE_CHANGED` 自动刷新 `/v1/models` 并提示重试。

**退出标准（MVP 里程碑）**：在默认计费部署下，原生 APK 可顺畅完成新建对话、选付费模型流式聊天与代码高亮、Web 与 Android 跨设备实时同步、后台 2 分钟恢复续传、多轮澄清、停止与重试、浅/暗主题无瑕疵。

---

### Phase 4：多模态采集、文档溯源与表格转换闭环

1. **Step 4.1 · F4 补全：附件芯片上传与原生 `AudioRecord` ASR（`:feature:composer` 第二部分）**
   - 系统文件/Photo Picker/拍照选择 → 带 `FileTypeBadge` 的附件芯片队列 → `ContentResolver` 流式上传 `/v1/attachments/drafts`（130s 超时 + 失败重试 + 切换对话 `DELETE` 回收）。
   - 动态申请 `RECORD_AUDIO` 权限 → 原生 `AudioRecord` 录制 `16000Hz / MONO / PCM_16BIT` 封装 WAV 上传 `/v1/speech/transcriptions`（310s 超时）→ 120s 自动截止与切后台/来电安全中止。
2. **Step 4.2 · F5 文档预览、网页快照、下载与表格转换草案（`:feature:documents` + `:feature:chat`）**
   - 对话详情抽屉/Sheet（「文件 / 问题目录」两 Tab）：前台 1.5s 解析状态轮询、手动解析/重试、删除、来源消息高亮定位。
   - PDF/Office/Excel 分页与单元格定位预览、复制配置公网 Origin 来源链接、PPT 幻灯片图（Coil 3 + 手势缩放）；网页快照阅读器；产物与附件经 `MediaDownloadManager` 写入系统 `Downloads` 并用 `FileProvider` 调系统应用打开。
   - **`TransformDraftCard` 表格模板转换草案**：原生折叠草案卡（来源/映射横滚表/多区域试算预览横滚表/预对账核验）+ `transformConfirm: { draftId }` 一键确认生成 + SSE 终态实时更新。

**退出标准**：真机验收拍照/文件上传、原生 16kHz 录音转写、PDF/Excel 单元格跳转、PPT 图像、网页快照、表格转换确认与成品 Excel 下载打开。

---

### Phase 5：钱包计费与生态业务模块按序交付（5 个独立 PR）

1. **PR 5.1 · F6 钱包、兑换码与消耗账单（`:feature:billing`，最高优先级）**：三 Tab（「钱包 / 余额流水 / 消耗」）、定点余额卡片、兑换码核销、6 类流水游标分页、多维筛选消耗与按日汇总、单笔 4 类 token 计价明细表 + 点击直达原会话、接通聊天内 `AnswerBill`（「查看账单」）、订阅 `billing.updated` 实时刷新。
2. **PR 5.2 · F7 会话分享（`:feature:sharing`）**：会话 ID 复制、创建向导（跨筛选多选消息与文件）、`SafeHtmlBlocks` 原生只读预览、系统 `ShareSheet` 分享、处理 `409 SHARE_PREVIEW_CHANGED`、分享列表分页与撤销。
3. **PR 5.3 · F8 技能市场与草稿保存（`:feature:skills`）**：「发现 / 已安装」双 Tab 与搜索、安装/启禁用/发布/删除（`ConfirmDialog` + Snackbar）、同步刷新输入框技能、聊天内 `SkillDraftCard`。
4. **PR 5.4 · F9 定时任务（`:feature:tasks`）**：一句话 AI 起草、4 种周期、Material 3 原生 DatePicker/TimePicker 与 IANA 时区选择、未来执行预览、前台 5s 轮询、启停/立即运行/删除、运行历史分页与直达对话/报告。
5. **PR 5.5 · F10 个人资料、偏好、QQ 接入与站内公告（`:feature:profile`）**：侧栏底部「外观」三态切换器与完整账号菜单、昵称/头像上传、个人偏好、QQ 绑定/4s 轮询/7 天会话浏览、站内公告与顶栏未读红点同步。

**退出标准**：全部 10 个业务域在浅/暗双主题下与新版 Web 100% 行为一致。

---

### Phase 6：离线体验增强、多形态适配与发布闭环

1. **Room 离线缓存（按需启用）**：在 `:core:storage` 落地 Room 实现 `ConversationCache`，实现冷启秒开与弱网浏览。
2. **深度链接与大屏自适应**：App Links 覆盖 `?conversation=<uuid>`（账单跳会话）、文档定位深链与可选公开分享链接；基于 `WindowSizeClass` 适配平板/折叠屏双/三栏布局。
3. **发布工程化与 CI**：R8/ProGuard 规则、Release 签名（Keystore 绝不入库）、GitHub Actions Android CI（`./gradlew testDebugUnitTest assembleDebug lintDebug`），按 [`docs/release-policy.md`](./release-policy.md) 发布。

---

## 4. 关键技术风险与应对预案

| 风险项 | 影响 | 应对策略 |
| --- | --- | --- |
| **移动端鉴权改动影响 Web 端 CSRF 防护** | 中间件分支处理不当可能削弱 Web 安全 | 强约束：任何携带 `__Host-personal_agent` Cookie 的请求与全部 `/v1/admin/*` 一律走原 `checkOrigin()`；仅无 Cookie + 合法移动端 Bearer 的用户接口走移动端通道，由 `mobile_auth_test.go` 强制守护 |
| **付费模型报价变更与定点金额精度风险** | 缺省或过期 `billingQuoteVersion` 导致发消息 409；浮点计算导致金额误差 | Phase 3 发消息必带 `billingQuoteVersion`，捕获 409 自动刷新模型目录；金额模型严禁使用 `Double`/`Float` |
| **流式 SSE 高频 `message.delta` 与代码高亮卡顿** | 高频重绘 Markdown + 语法高亮导致掉帧 | `:core:network` 对 `message.delta` 做 30–50ms 节流；流式阶段禁用语法高亮，终态后异步高亮并按块缓存 AST |
| **并发 401 引发 Refresh Token 误判重放吊销** | 并发请求同时拿旧 RefreshToken 刷新触发整链吊销 | `TokenRefreshAuthenticator` 使用全局 `Mutex` 串行刷新，等待队列获取锁后复用最新 Token 重试 |
| **后台 Doze 导致 SSE 静默假死** | 锁屏切回后停更 | `ProcessLifecycleOwner` 退后台超 15s 主动断开 SSE 并暂停轮询；回前台按 `after=cursor` 立刻重连（410 重拉全量快照） |
| **开发/局域网自签证书连接失败** | 本地 HTTPS 测试环境证书不受系统 CA 信任 | Release 严格校验系统 CA（支持用户主动安装的 `<certificates src="user" />`）；仅 Debug 构建允许配置开发 CA 证书 |

---

## 5. 各阶段 PR 验收检查表

遵循仓库 [`AGENTS.md`](../AGENTS.md)，各阶段以 `dev` 为目标分支提 PR 时，在 PR 说明中记录实际验证结果：

- [ ] **Go 后端检查**（Phase 1 必选）：`cd backend-go && go test ./...` 全通过，附移动端鉴权、计费报价与 Web Cookie CSRF 隔离用例结果。
- [ ] **Web 端非回归检查**（Phase 1 必选）：现有 `verify-app-login.mjs`、`verify-chat-workspace.mjs` 等脚本回归通过。
- [ ] **Android 构建与单测检查**（Phase 2 起）：`./gradlew testDebugUnitTest assembleDebug lintDebug` 通过。
- [ ] **双主题与真机检查**（Phase 2 起）：记录测试机型、Android 版本，覆盖**浅色 / 暗色 / 跟随系统**三态外观、弱网、切后台恢复与手势返回。
