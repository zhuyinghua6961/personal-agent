# 原生 Android 应用：架构设计与功能模块拆分

基线为 `origin/dev` 的 `2dec8e7`（分支 `mobile-dev`）。本文基于最新**类 OpenAI 极简三态主题前端**、**默认启用的 Token 计费与钱包体系**及**表格模板转换能力**，定义将 Personal Agent 落地为**纯原生 Android 应用（Kotlin + Jetpack Compose，零 WebView）**的边界范围、后端审计、原生技术栈、Gradle 多模块拆分及核心接口契约。

配套后端改造与分阶段开发顺序见 [原生 Android 后端改造与实施计划](./android-app-refactor-plan.md)。

---

## 1. 产品范围与多端边界

采用纯原生 Android 路线后，**现有 Web 前端（`frontend/user`、`frontend/admin-vue`）保持原样不重构**，由共享的 Go 后端（`backend-go`）统一支撑 Web 端与 Android 原生端。后端服务器地址与自助账号开关通过 Android 构建配置文件（Gradle `local.properties` / `BuildConfig`）直接注入，App 启动直达登录或聊天工作区，**不额外开发服务器引导页和服务端配置发现接口**。

| 现有端/入口 | 仓库位置 | 在原生 Android 方案中的定位 | 处理策略 |
| --- | --- | --- | --- |
| 用户端工作区 | [`frontend/user`](../frontend/user) | **功能、交互与视觉对照基准** | 不改动业务代码；全部 **10 个业务域**按本方案在 `android/` 下原生实现，视觉严格对齐新版 [`DESIGN.md`](../DESIGN.md)（含浅/暗/跟随系统三态主题） |
| 会话只读分享页 | [`frontend/user/share.html`](../frontend/user/share.html) · [`share.tsx`](../frontend/user/src/share.tsx) | **次级只读入口** | App 内「创建/预览/管理分享」全原生实现；访客 `/s#<token>` 链接首版走系统浏览器，后期通过 Android App Links 在 App 内原生打开 |
| 管理后台 | [`frontend/admin-vue`](../frontend/admin-vue) | **首版不原生化** | 面向 `owner`/`operator` 的重表格配置台；管理员登录返回 `/admin/...` 时，提示并通过 **Chrome Custom Tabs** 打开配置域名下的 Web 管理后台 |
| Go 业务后端 | [`backend-go`](../backend-go) | **唯一共享业务与数据底座** | **0 数据库迁移、0 业务接口改动**；仅物理隔离地新增移动端 Token 鉴权端点与 Bearer 鉴权分支，Web Cookie/CSRF 安全逻辑 100% 不动 |

---

## 2. 后端与新版前端现状审计

原生 Android 通过 OkHttp 直连配置文件指定的 HTTPS 后端，**不存在 WebView 兼容、浏览器 CORS 预检与第三方 Cookie 限制**。结合最新 `origin/dev`（`2dec8e7`）审计结果，需重点对齐以下 4 项契约：

### 2.1 认证与会话机制（物理隔离扩展）

- **现状**：[`auth.go`](../backend-go/internal/backend/auth.go) 仅支持 `__Host-personal_agent` Cookie（`HttpOnly; Secure; SameSite=Lax`），[`http.go`](../backend-go/internal/backend/http.go) 对所有写请求强制 `checkOrigin()` 校验 `Origin == PUBLIC_USER_ORIGIN`，且默认 `SESSION_IDLE_TTL=30m`、`SESSION_ABSOLUTE_TTL=24h`。
- **原生扩展策略（Web 零影响）**：
  - Web 原有 `/v1/session/*`、Cookie 会话、`/v1/admin/*` 与 `checkOrigin()` **一行不动**；
  - 新增移动端独立鉴权端点（`POST /v1/mobile/session/{challenge,login,refresh,logout}`）及互斥 Bearer 鉴权分支（仅无会话 Cookie 且携带合法移动端 `Authorization: Bearer` 且非 `/v1/admin/*` 的请求进入），支持 AccessToken + 30 天滑动轮换 RefreshToken，并与 `accounts.status`、`session_epoch` 实时联动吊销。

### 2.2 配置文件注入与计费前置约束

- **编译期配置注入**：在 `android/` 通过 `local.properties` / Gradle `BuildConfig` 配置 `API_BASE_URL`（如 `https://your-domain.com`）与 `SELF_SERVICE_ENABLED`（对应 Web 的 `VITE_ACCOUNT_SELF_SERVICE`），省去服务器引导页与额外配置接口；Debug 构建可按需切换测试环境。其余能力（`/v1/billing/capabilities`、`/v1/conversations` 中的 `scheduledTasksEnabled`/`exportFormats`、`/v1/conversation-share-capabilities`）直接复用现有接口。
- **默认启用的计费报价校验**：主干现已默认启用 Token 计费（[`token-billing-implementation.md`](../docs/token-billing-implementation.md)）。[`conversations.go`](../backend-go/internal/backend/conversations.go) 校验提交体中的 **`billingQuoteVersion`**，缺省或过时直接返回 **`409 BILLING_PRICE_CHANGED`**。原生聊天 MVP 阶段必须同步传 `billingQuoteVersion` 并实现 409 自动刷新模型目录。
- **计费与轨迹渠道口径**：后端交互式对话固定记为 `channel = "web"`，账单筛选（[`billing_history.go`](../backend-go/internal/backend/billing_history.go)）与轨迹查询（[`turn_trace.go`](../backend-go/internal/backend/turn_trace.go)）校验 `web`/`qq`/`scheduled`。原生 Android 首版直接复用既有会话提交入口与计费口径，零破坏对账体系。

### 2.3 后端统一超时基线对齐

[`backend-go/internal/timeouts/defaults.env`](../backend-go/internal/timeouts/defaults.env) 已统一 10 项超时预算（`TURN_TIMEOUT_SECONDS=600`、`RECOGNITION_TIMEOUT_SECONDS=300`、`FILE_IO_TIMEOUT_SECONDS=120`）。Android OkHttp 按接口分层配置超时：
- 常规 JSON 请求：connect `10s` / read `30s`（发消息/取消沿用 15–30s + `Idempotency-Key` 安全重试）；
- 文件上传（`/v1/attachments/drafts`、`/v1/profile/avatar`）：write/read `130s`；
- 语音转写（`/v1/speech/transcriptions`）：read `310s`（对齐 `RECOGNITION_TIMEOUT_SECONDS` + 余量）；
- SSE 事件流（`/v1/events`）：readTimeout `0`（无限），依靠服务端心跳与前后台生命周期管控。

### 2.4 特殊数据与新版 UI 原生适配清单

| 能力 | 现有后端/新版 Web 契约 | 纯原生 Android 适配方式（无 WebView） |
| --- | --- | --- |
| 登录图形验证码 | `POST /v1/mobile/session/challenge` 返回 `data:image/png;base64,...` | `Base64.decode` → `BitmapFactory` → Compose `ImageBitmap` |
| 实时事件流（SSE） | `GET /v1/events?after=<cursor>`，覆盖 **15 种业务事件**（含 `billing.updated`）+ `error` 帧 | `okhttp-sse` 原生消费 + 指数退避 + 前后台补偿；`410`/`CURSOR_EXPIRED` 触发全量重拉 |
| 受鉴权图片 | 头像、附件 `?inline=1`、PPT `/slide-image?page=N` | **Coil 3** 注入带 Bearer 拦截器的 `OkHttpClient`，统一缓存与鉴权 |
| 聊天正文与代码高亮 | Markdown + GFM + 12 语种代码高亮（[`AnswerMarkdown.tsx`](../frontend/user/src/AnswerMarkdown.tsx) 流式关高亮、终态开高亮）+ 文档/快照引用 | 原生 Compose Markdown 渲染器：**流式阶段纯等宽文本，终态后异步语法高亮**；代码块带语言头栏与一键复制；拦截 `/?conversation=...` 与 `#snapshot-...` 原地打开原生视图 |
| 表格模板转换草案 | `skill.transformDraft`（[`TransformDraftCard.tsx`](../frontend/user/src/TransformDraftCard.tsx)）+ `transformConfirm: { draftId }` | 原生可折叠草案卡片（来源统计、字段映射横滚表、多区域试算预览表、预对账核验列表与确认按钮） |
| 金额与账单明细 | 定点微单位十进制字符串（如 `"0.025000"`），禁止浮点计算 | Kotlin 模型一律用 `String`/`BigDecimal`（严禁 `Double`/`Float`），展示启用 `tnum` 等宽数字 |
| 分享内容预览 | `POST .../shares/preview` 返回严格白名单无属性 HTML（`{ role, html }`） | 轻量 HTML 解析器（Jsoup）直接将白名单标签映射为原生 Compose 块渲染 |
| 语音输入（ASR） | `POST /v1/speech/transcriptions`，`multipart/form-data` 上传 16kHz 单声道 WAV（≤ 8 MiB / 120s） | Android 原生 `AudioRecord` 录制 16kHz 16-bit 单声道 PCM 封装 WAV 上传 |

---

## 3. 原生技术栈与新版设计系统基线

- **系统基线**：`minSdk = 26`（Android 8.0+），`targetSdk = 35`（适配 Android 15 Edge-to-Edge 与预测性返回手势），JDK 17+，Kotlin 2.x，Gradle Version Catalog（`libs.versions.toml`）。
- **UI 与三态主题（严格对齐新版 [`DESIGN.md`](../DESIGN.md) OpenAI Minimalist 规范）**：
  - **三态外观切换**：`ThemePreference = SYSTEM | LIGHT | DARK`（对标 [`frontend/theme.ts`](../frontend/theme.ts)），持久化到 DataStore，并在 `MainActivity` 实时联动状态栏/导航栏深浅图标反色；
  - **浅色色板**：`accent=#0d0d0d`（白字）、`ink=#0d0d0d`、`secondary=#5d5d5d`、`canvas=#ffffff`、`rail=#f9f9f9`、`surface=#ffffff`、`divider=rgba(0,0,0,0.08)`、`controlBorder=rgba(0,0,0,0.14)`、`success=#0d7a52`、`warning=#b45309`、`danger=#dc2626`；
  - **暗色色板**：`accent=#ffffff`（黑字）、`ink=#ececec`、`secondary=#a1a1aa`、`canvas=#212121`、`rail=#171717`、`surface=#2a2a2a`、`divider=rgba(255,255,255,0.09)`、`controlBorder=rgba(255,255,255,0.15)`、`success=#34d399`、`warning=#fbbf24`、`danger=#f87171`；
  - **圆角与版式**：`xs=6.dp`、`control=8.dp`、`panel=12.dp`、`dialog=16.dp`、`composer=24.dp`（悬浮胶囊输入栏）、`pill=9999.dp`；用户气泡轻底右对齐、助手无框直排；
  - **动效与图标**：`120–240ms`、`ease-out (0.23, 1, 0.32, 1)`、`ease-drawer (0.32, 0.72, 0, 1)`、按压 `scale(0.97)`、弹窗进场 `scale(0.96)`；品牌标识为新版线性对话气泡+双眼 `BrandMark`（[`Brand.tsx`](../frontend/user/src/Brand.tsx)）；全局图标收敛为 `14/16/20.dp` 三档；
  - **全局轻提示与确认框**：统一 `PaSnackbarHost`（对标 [`frontend/toast.ts`](../frontend/toast.ts)）与 `ConfirmDialog`（对标 [`ConfirmDialog.tsx`](../frontend/user/src/ConfirmDialog.tsx)）。
- **架构模式**：单 Activity + Navigation Compose（Type-Safe Routes）+ 单向数据流 MVI/MVVM（`ViewModel` + `StateFlow` + `SharedFlow`）+ Hilt + Coroutines。
- **网络与本地存储**：OkHttp + `okhttp-sse` + Retrofit + `kotlinx.serialization`；Android Keystore 加密存储令牌；DataStore 保存三态主题与默认模型偏好；`:core:storage` 预留 `ConversationCache` 接口（首版服务端快照 + 内存态，Phase 6 按需接入 Room）。
- **媒体与系统能力**：Coil 3、`AudioRecord`、`ActivityResultContracts`（文件/Photo Picker/拍照）、`MediaStore` + `FileProvider`、Chrome Custom Tabs（外链与管理后台）、`Intent.ACTION_SEND`（系统分享）。

---

## 4. 目标分层架构

采用标准 Gradle 多模块单向依赖架构（`:feature:*` 禁止横向互依赖，跨模块跳转与 Sheet 复用由 `:app` 导航或 `:core:*` 契约桥接）：

```mermaid
flowchart TD
  APP[":app\nMainActivity · BuildConfig · NavGraph · Edge-to-Edge"]

  subgraph FEATURES["业务特性层 (10 个 :feature:*)"]
    direction LR
    F1[":feature:auth\n登录与账号自助"]
    F2[":feature:conversations\n会话搜索/分桶抽屉"]
    F3[":feature:chat\n对话流/执行轴/澄清/草案"]
    F4[":feature:composer\n胶囊输入/报价/附件/ASR"]
    F5[":feature:documents\n文件/文档定位/网页快照"]
    F6[":feature:billing\n钱包/兑换码/流水/账单"]
    F7[":feature:sharing\n会话分享与原生预览"]
    F8[":feature:skills\n技能市场与草稿"]
    F9[":feature:tasks\n定时任务与运行历史"]
    F10[":feature:profile\n资料/外观/偏好/QQ/公告"]
  end

  subgraph CORE["核心基础层 (6 个 :core:*)"]
    direction LR
    C1[":core:designsystem\nOpenAI双主题/三态外观/Snackbar"]
    C2[":core:ui\nMarkdown高亮/HTML块/Coil/确认框"]
    C3[":core:model\n领域模型/计费/15种SSE事件"]
    C4[":core:network\nBuildConfig BaseUrl/OkHttp/SSE/分层超时"]
    C5[":core:auth\nKeystore令牌/刷新锁/会话态"]
    C6[":core:storage\nDataStore/MediaStore/缓存边界"]
  end

  API["backend-go\n/v1/mobile/session/* · /v1/*"]

  APP --> FEATURES
  APP --> CORE
  FEATURES --> CORE
  C4 --> C3
  C4 --> C5
  C5 --> C6
  C2 --> C1
  C4 --> API
```

---

## 5. 功能模块拆分清单

### 5.1 壳与核心基础模块（`:app` + 6 个 `:core:*`）

| 模块 | 核心职责 | 关键内部组件 |
| --- | --- | --- |
| **`:app`** | 应用入口、注入配置、顶层导航、三态系统栏联动与深度链接 | `MainActivity`（Edge-to-Edge 动态浅/暗 `SystemBarStyle`、预测性返回）、`AppConfig`（从 `BuildConfig` 提供 `apiBaseUrl` / `selfServiceEnabled`）、`AppNavHost`（支持 `?conversation=<uuid>` 跳转）、管理员外跳 Chrome Custom Tabs、App Links |
| **`:core:designsystem`** | 落地新版 [`DESIGN.md`](../DESIGN.md) 黑白灰高质感双主题与动效规范 | `PersonalAgentTheme`（Light/Dark/System）、Color/Typography/Shape/Motion Tokens、`BrandMark`（气泡双眼线性 SVG）、`PaButton`（按压缩放）、`SelectPill`、`ConnectionDot`、`PaSnackbarHost` |
| **`:core:model`** | 纯 Kotlin 领域模型与协议契约（无 Android 依赖，便于 JVM 单测） | `ConversationSummary`、`Message`（含 `billingId`）、`Model`（含 `billingQuote`）、`TurnStep`、`ContextBudget`、`Clarification`、`TransformDraft`、`Wallet`、`LedgerEntry`、`BillingUsage`、`BillDetail`、`SyncEvent`（15 种 SSE 事件 sealed hierarchy） |
| **`:core:network`** | 配置文件 `baseUrl` 接入、分层超时 OkHttp、Token 刷新与 SSE 同步引擎 | `BearerAuthInterceptor`、`TokenRefreshAuthenticator`（`Mutex` 串行刷新防重放雪崩）、分层 `OkHttpClient`（常规/上传/ASR/SSE）、`IdempotencyKeyGenerator`、`ApiError`、`RealtimeSyncEngine`（`okhttp-sse` + 指数退避 + 全局 `billingUpdated` 事件流） |
| **`:core:auth`** | Keystore 安全令牌存储、登录态与全局会话生命周期 | `TokenVault`（Keystore 加密存储 Access/Refresh Token）、`SessionState`（`LoggedOut`/`Authenticated`/`Suspended`）、401/账号停用全局清理 |
| **`:core:storage`** | 非敏感配置存储、Android 文件读写与下载、离线缓存边界 | `AppPreferencesStore`（三态主题、默认模型）、`MediaDownloadManager`（`MediaStore.Downloads` + `FileProvider`）、`FileUploadReader`（`ContentResolver` 流式读）、预留 `ConversationCache` |
| **`:core:ui`** | 跨特性复用的原生渲染与交互组件 | `MarkdownContent`（GFM + 12 语种终态代码高亮 + 复制头栏 + 表格横滑 + 引用拦截）、`SafeHtmlBlocks`（白名单 HTML 映射 Compose）、`AuthenticatedImage`（Coil 3）、`FileTypeBadge`、`ConfirmDialog`（含危险态样式） |

### 5.2 业务特性模块（10 个 `:feature:*`）

完整对齐最新 `origin/dev`（`2dec8e7`）用户端所有功能：

| 编号 | Gradle 模块 | 新版 Web 对照源码 | 对接 Go 后端接口 | 原生功能与交互设计 |
| --- | --- | --- | --- | --- |
| **F1** | `:feature:auth` | [`Login.tsx`](../frontend/user/src/Login.tsx)、[`account.tsx`](../frontend/user/src/account.tsx)、[`PasswordField.tsx`](../frontend/user/src/PasswordField.tsx) | `POST /v1/mobile/session/{challenge,login,refresh,logout}`、`GET /v1/session/destination`、`/v1/account/change/*`、`POST /v1/mobile/account/{register,reset}/*` | 用户名/密码/6 位图形验证码原生登录（Base64 PNG 直接解码）；按 `BuildConfig.SELF_SERVICE_ENABLED` 动态展示注册/找回/改密与 60s 倒计时；管理员登录后提示并拉起 Chrome Custom Tabs 打开配置域名下的 `/admin/...` |
| **F2** | `:feature:conversations` | [`ConversationHistory.tsx`](../frontend/user/src/ConversationHistory.tsx)、[`conversations.ts`](../frontend/user/src/conversations.ts) | `GET /v1/conversations`、`PATCH /v1/conversations/{id}`、`POST /v1/conversations/{id}/title-suggestion` | 左侧 `ModalNavigationDrawer`（平板自适应常驻）：新建对话、功能快捷入口（定时任务/技能市场/QQ 会话）、**顶部实时搜索框（命中归档自动展开）**；分组展示「置顶」+ 非置顶按 **「今天 / 近 7 天 / 更早」时间分桶** + 折叠「已归档 (N)」；排队/生成动画与未读绿点/失败红标；重命名（含 AI 参考标题）、置顶、归档 + Snackbar 提示 |
| **F3** | `:feature:chat` | [`ConversationMessages.tsx`](../frontend/user/src/ConversationMessages.tsx)、[`AnswerMarkdown.tsx`](../frontend/user/src/AnswerMarkdown.tsx)、[`TurnProcess.tsx`](../frontend/user/src/TurnProcess.tsx)、[`ContextUsage.tsx`](../frontend/user/src/ContextUsage.tsx)、[`ClarificationPanel.tsx`](../frontend/user/src/ClarificationPanel.tsx)、[`TransformDraftCard.tsx`](../frontend/user/src/TransformDraftCard.tsx) | `GET /v1/conversations/{id}`、`POST /v1/conversations[/{id}/turns]`、`POST .../cancel`、`POST .../results/{id}/read` | 空会话页展示 `BrandMark` + **4 张场景快捷引导卡（Starter Prompts）**；`LazyColumn` 粘底跟随 + **回到底部悬浮 FAB**；原生 Markdown（流式纯文本、终态 12 语种代码高亮与复制）；`TurnProcess` 执行轴；`ContextUsage` 上下文用量环与明细 Sheet；`ClarificationPanel` 结构化多轮澄清弹窗；**`TransformDraftCard` 表格映射草案卡片（来源/映射表/多区域试算预览/预对账核验/一键确认生成）**；助手操作栏（**复制回复**、导出 MD/Word/PDF、**查看本轮账单**、失败重试）；提交必传 **`billingQuoteVersion`** 并处理 `409 BILLING_PRICE_CHANGED`；曝光自动上报已读；顶栏展示同步点与**公告未读红点** |
| **F4** | `:feature:composer` | [`Composer.tsx`](../frontend/user/src/Composer.tsx)、[`useDraftAttachments.ts`](../frontend/user/src/useDraftAttachments.ts)、[`useSpeechInput.ts`](../frontend/user/src/useSpeechInput.ts)、[`skillCommand.ts`](../frontend/user/src/skillCommand.ts) | `GET /v1/models`、`GET /v1/skills`、`POST/DELETE /v1/attachments/drafts`、`POST /v1/speech/transcriptions` | **悬浮 24dp 胶囊输入栏** + 圆形高对比向上发送按钮（`ArrowUp`）/ 停止按钮；待发附件展示为带 `FileTypeBadge` 与大小的芯片卡片（最多 8 个，系统文件/Photo Picker/拍照、失败重试/删除回收）；模型/思考模式/推理强度胶囊按钮 + BottomSheet 选择器（**展示每百万 token 输入/输出报价 `billingQuote`**）；`/skills` 快捷联想与选中技能徽章；原生 `AudioRecord` 16kHz WAV 录音条（权限引导、120s 上限、切后台/来电安全中止） |
| **F5** | `:feature:documents` | [`ConversationSidebar.tsx`](../frontend/user/src/ConversationSidebar.tsx)、[`DocumentPreview.tsx`](../frontend/user/src/DocumentPreview.tsx)、[`WebSnapshotPreview.tsx`](../frontend/user/src/WebSnapshotPreview.tsx)、[`FileTypeIcon.tsx`](../frontend/user/src/FileTypeIcon.tsx) | `GET/DELETE /v1/conversations/{id}/files[/{fileID}]`、`POST .../document`、`GET .../segments[/{sourceID}]`、`GET .../slide-image`、`GET .../web-snapshots/{snapshotId}` | 右侧详情 Sheet/抽屉（分「文件 / 问题目录」两 Tab）；区分上传与生成文件、前台 1.5s 解析状态轮询、手动解析/重试、定位来源消息；PDF/Office/Excel 分页与单元格高亮定位预览、PPT 幻灯片图（Coil 3 + 手势缩放）；网页快照全屏阅读器（切换已保存资料/采用段落 + Custom Tabs 打开原网页）；产物下载到系统 `Downloads` 并用 `FileProvider` 调系统应用打开 |
| **F6** | `:feature:billing` | [`WalletDialog.tsx`](../frontend/user/src/WalletDialog.tsx)、[`BillingUsage.tsx`](../frontend/user/src/BillingUsage.tsx)（含 `AnswerBill`） | `GET /v1/billing/capabilities`、`GET /v1/billing/wallet`、`GET /v1/billing/ledger`、`POST /v1/billing/redeem`、`GET /v1/billing/usage`、`GET /v1/billing/usage/{id}` | **独立计费模块**：三 Tab 页面/Sheet（「钱包 / 余额流水 / 消耗」）：可用/预留/7 天内到期定点余额卡片 + 一次性兑换码核销；6 类流水（发放/兑换/扣回/到期/消耗/冲正）游标分页；消耗查询支持日期/渠道/模型/状态筛选、汇总统计、按日折叠汇总与单笔展开；单笔账单明细（4 类 token 计价表、理论费用/舍入差额/平台承担/实扣、冲正信息、**点击直达原会话**）；响应 `billing.updated` SSE 自动刷新；同时向 `:feature:chat` 暴露 `TurnBillSheet` 供回复旁「查看账单」调用 |
| **F7** | `:feature:sharing` | [`ConversationShare.tsx`](../frontend/user/src/ConversationShare.tsx)、[`SharedConversation.tsx`](../frontend/user/src/SharedConversation.tsx) | `GET /v1/conversation-share-capabilities`、`POST/GET/DELETE /v1/conversations/{id}/shares*` | 顶栏入口：查看/复制完整会话 UUID；创建分享向导（标题、1/7/30 天有效期、最近 3 轮/全部/自定义跨筛选多选、勾选文件）→ `SafeHtmlBlocks` 原生预览 → 生成链接并调起 Android 系统 `ShareSheet` 或复制；处理 `409 SHARE_PREVIEW_CHANGED`；分享列表分页与确认撤销 |
| **F8** | `:feature:skills` | [`SkillMarket.tsx`](../frontend/user/src/SkillMarket.tsx)、`SkillDraftCard` | `GET /v1/skills`、`GET /v1/skill-market`、`PATCH/DELETE /v1/skills/{id}`、`POST /v1/skill-drafts/{turnId}/save` | 「发现 / 已安装」双 Tab + 本地搜索；安装/启用/禁用/发布/删除（统一 `ConfirmDialog`）；操作成功后同步刷新 `:feature:composer` 技能列表；提供内嵌聊天的 `SkillDraftCard`（展开指令 + 一键保存 + Snackbar 反馈） |
| **F9** | `:feature:tasks` | [`ScheduledTasks.tsx`](../frontend/user/src/ScheduledTasks.tsx) | `/v1/scheduled-tasks/*`、`POST /v1/conversations/{id}/scheduled-tasks` | 独立页面 + 对话内快捷创建；一句话 AI 起草、4 种周期（日历多时间点/固定间隔/单次/Cron）、Material 3 原生 DatePicker/TimePicker 与 IANA 时区选择、未来执行预览；前台 5s 轮询、启停/立即运行/删除（`ConfirmDialog` + Snackbar）、运行历史分页与直达执行对话/报告消息 |
| **F10** | `:feature:profile` | [`Profile.tsx`](../frontend/user/src/Profile.tsx)、[`Preferences.tsx`](../frontend/user/src/Preferences.tsx)、[`QQSettings.tsx`](../frontend/user/src/QQSettings.tsx)、[`QQSessions.tsx`](../frontend/user/src/QQSessions.tsx)、`main.tsx` 中 `Announcements` | `/v1/profile*`、`/v1/profile/im/qq*`、`/v1/announcements*` | 侧栏底部**「外观」三态主题切换器（跟随系统 / 浅色 / 暗色）** + 账号菜单（编辑资料、个人偏好、IM 接入、余额与用量入口、修改密码、退出登录）；昵称与头像上传（相册/拍照）；个人偏好（称呼/风格/语言/恢复默认）；QQ 机器人绑定与 4s 前台状态轮询、QQ 会话 7 天只读浏览；站内公告分页与幂等已读（同步消除顶栏红点） |

---

## 6. 核心服务端与同步契约设计

### 6.1 后端移动端鉴权契约（Phase 1 交付 · Web 零影响）

严格隔离于现有 Web Cookie 会话与管理端路由，**0 数据库迁移、0 业务接口改动**：

| 方法与路径 | 鉴权要求 | 职责与安全要点 |
| --- | --- | --- |
| `POST /v1/mobile/session/challenge` | 公开（按 IP 限流） | 复用既有 `challenge` 图形验证码生成逻辑（不要求浏览器 `Origin` 头，不改变 Web `/v1/session/challenge` 规则） |
| `POST /v1/mobile/session/login` | 公开（校验图形验证码 + 限流） | 复用密码校验与限流，签发 `{ accessToken, accessExpiresAt, refreshToken, refreshExpiresAt, path }`；Redis 使用独立 `mobile-access:` / `mobile-refresh:` 前缀 |
| `POST /v1/mobile/session/refresh` | 提交 `refreshToken` | 执行 **Refresh Token 单次滑动轮换**（旧 Token 立即失效；检测重放时整链吊销该设备 `familyId`）；校验 `accounts.status='active'` 与 `session_epoch` |
| `POST /v1/mobile/session/logout` | `Bearer` 或 `refreshToken` | 立即删除 Redis 中对应设备令牌链，返回 `204` |
| `POST /v1/mobile/account/{register,reset}/{code,confirm}` | 公开（仅当 `s.self != nil`） | 复用既有自助注册/找回逻辑，无需浏览器 `Origin` 头；已登录后的改密继续直接走 Bearer 鉴权的 `/v1/account/change/*` |
| 所有现有 `/v1/*` 用户接口 | 兼容 Cookie **或** `Authorization: Bearer <accessToken>` | 1. **仅当请求不含会话 Cookie、携带合法移动端 Bearer Token、且非 `/v1/admin/*` 与非 `/v1/public/conversation-share` 时**，走移动端鉴权并跳过浏览器 `Origin` 检查；<br>2. 携带 Cookie 的所有浏览器请求与 `/v1/admin/*` 100% 沿用原 `checkOrigin()`；<br>3. `/v1/events` SSE 持续复查令牌与 `session_epoch`，停用账号或改密时秒级断开 |

> **会话时长配置**：移动端 `MOBILE_ACCESS_TTL` 默认 `1h`、`MOBILE_REFRESH_TTL` 默认 `30d`（环境变量可配，独立于 Web 的 `SESSION_IDLE_TTL` / `SESSION_ABSOLUTE_TTL`）。

### 6.2 SSE 实时同步事件契约（15 种事件全对齐）

`:core:network` 与 `:core:model` 完整消费 [`frontend/user/src/conversations.ts`](../frontend/user/src/conversations.ts) 的全部 15 种业务事件与错误帧：

- **会话级（4 种）**：`conversation.created`、`conversation.updated`、`conversation.task_result_added`（当前打开会话补拉详情快照）、`conversation.result_read`
- **轮次与流式（10 种）**：`turn.queued`、`turn.started`、`turn.skill`、`turn.context`、`turn.step`、`message.delta`、`message.web`、`message.attachment_removed`、`turn.completed`（含 `executedDraftId` / `supersededDraftId` 联动更新 `TransformDraftCard`）、`turn.failed`（含 `failedDraftId`）
- **计费实时通知（1 种）**：`billing.updated`（`{ id, turnId? }`：广播刷新钱包/流水/消耗/单笔账单，命中 `turnId` 时实时回写对应助手消息 `billingId`）
- **控制帧**：`error`（`CURSOR_EXPIRED` 等价 HTTP `410`，客户端重置游标并重拉列表 + 当前详情快照）

---

## 7. 目标仓库目录结构

```text
personal-agent/
├── backend-go/                       # 扩展：mobile_auth.go 及安全/隔离单测（0 迁移、0 业务改动）
├── frontend/                         # 保持不变（新版 OpenAI 风格 Web 用户端与 Vue 管理后台）
├── docs/
│   ├── android-app-module-breakdown.md
│   └── android-app-refactor-plan.md
└── android/                          # 新建：纯原生 Android 多模块工程
    ├── settings.gradle.kts
    ├── build.gradle.kts
    ├── local.properties.example      # API_BASE_URL / SELF_SERVICE_ENABLED 配置示例
    ├── gradle/
    │   └── libs.versions.toml        # 统一依赖版本目录
    ├── app/                          # :app（MainActivity, BuildConfig, NavGraph, Edge-to-Edge）
    ├── core/
    │   ├── designsystem/             # :core:designsystem (OpenAI 浅/暗三态主题, BrandMark, Snackbar)
    │   ├── model/                    # :core:model (纯 Kotlin DTO/计费定点模型/15 种 SSE 事件)
    │   ├── network/                  # :core:network (BuildConfig BaseUrl, 分层超时 OkHttp, okhttp-sse, 刷新锁)
    │   ├── auth/                     # :core:auth (TokenVault, SessionState)
    │   ├── storage/                  # :core:storage (DataStore, MediaStore, Cache 接口)
    │   └── ui/                       # :core:ui (Markdown 高亮, SafeHtmlBlocks, Coil, ConfirmDialog)
    └── feature/
        ├── auth/                     # F1 登录与账号自助
        ├── conversations/            # F2 搜索/时间分桶会话抽屉
        ├── chat/                     # F3 引导卡/聊天流/执行轴/澄清/表格转换草案
        ├── composer/                 # F4 24dp 胶囊输入/模型报价/附件芯片/原生 AudioRecord
        ├── documents/                # F5 文件列表/文档定位/PPT 图/网页快照/下载打开
        ├── billing/                  # F6 钱包/兑换码/流水/多维消耗查询/单笔账单明细
        ├── sharing/                  # F7 会话分享/原生预览/系统分享
        ├── skills/                   # F8 技能市场/草稿卡片
        ├── tasks/                    # F9 定时任务/运行历史
        └── profile/                  # F10 资料/外观切换/偏好/QQ 接入与会话/站内公告
```
