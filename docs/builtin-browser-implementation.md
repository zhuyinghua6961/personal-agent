# 内置浏览器实现设计

首版让用户在聊天中打开一个公开网页、核对助手采用的原文，并围绕同一版本追问。浏览器由服务端运行，桌面端在聊天旁展示页面，窄屏用单栏切换。实时筛选和人工接管作为后续阶段。

## 场景与取数规则

| 用户操作 | 后端取数 | 用户看到的结果 |
| --- | --- | --- |
| 在回答里点击已有网页引用 | GET 现有网页快照，按 ID 取该版本正文和本轮采用段落 | 网页资料、获取时间、原网页入口。有浏览器截图时可切换查看 |
| 在快照里点「让助手读此页」 | 发消息时携带 `snapshotId`，Go 读取所选快照作为本轮网页证据 | 回答继续引用该版本。已有搜索摘要仍标为摘要 |
| 在输入框选择「内置浏览器」并发送带网址的问题 | Go 运行一次 `browser.read`，由 Chromium 载入目标页 | 执行过程显示打开结果，回答引用实际读取的正文，可查看截图 |
| 普通消息里给一个网址，或要求更新已有 Fetch 资料 | 现有 Intent 决定是否调用 Search／Fetch | 按现行方式展示引用和抓取版本 |
| 在浏览器快照点「重新获取」 | 以快照的公开原网页网址发起新的浏览器轮次 | 成功时生成新版本，旧引用依然指向旧版本 |
| 在实时浏览器点「让助手读此页」 | 后续阶段从指定的当前标签页读取渲染结果 | 回答对应当前筛选、展开等页面状态 |

快照读取不发起站点请求。实时模式读取当前文档，不刷新或重新导航。浏览器截图是预览，模型默认接收截断规则明确的文本证据。网页需要登录时，首版显示失败原因和「在外部打开」，用户可在外部处理。

## 首版架构

```mermaid
flowchart LR
    UI["React 聊天和网页资料面板"] --> API["Go API：轮次、归属、幂等"]
    API --> Queue["现有对话 Worker 调度"]
    Queue --> Harness["Go Harness：取证、预算、引用"]
    Harness --> Worker["Node.js Browser Worker"]
    Worker --> Chromium["Playwright + Chromium"]
    Chromium --> Proxy["受限网络出口"]
    Proxy --> Web["公开网页"]
    Harness --> PG["PostgreSQL：网页正文、截图、轨迹"]
    Harness --> Runtime["TypeScript Agent Runtime：模型适配"]
    PG --> API
    API -->|"SSE 与快照 GET"| UI
```

- **Go API 与 Harness**接收显式浏览器意图，校验请求、资源归属和轮次状态。Harness 复用现有网页证据、上下文预算、引用和执行过程。入口见 [conversations.go](../backend-go/internal/backend/conversations.go)、[turn_intent.go](../backend-go/internal/backend/turn_intent.go) 和 [turn_harness.go](../backend-go/internal/backend/turn_harness.go)。
- **Node.js Browser Worker**只承接受约束的页面读取。Chromium 用 Playwright 渲染，使用新的非持久 `BrowserContext`，返回最终网址、标题、截取标记、可见正文和可选 PNG。Worker 没有数据库或模型凭证。对话 Worker 通过一次私有 HTTP 调用完成读取，复用现有轮次调度。
- **React**复用 [WebSnapshotPreview](../frontend/user/src/WebSnapshotPreview.tsx)、[对话事件 reducer](../frontend/user/src/conversations.ts) 和执行过程入口。首版 SSE 沿用 `turn.step`、`message.web` 和现有终态事件，快照内容按需 GET。API 和代码命名以下均为拟议契约。

直接嵌入第三方 iframe 会受站点嵌入策略约束，React 也无法读取跨源 DOM。把 Chromium 放进现有 Runtime 能少一次 RPC，但会让第三方网页和模型凭证所在进程或网络域相邻，并把浏览器内存压力带到模型调用。单独部署 Worker 增加镜像、内网调用和出口策略维护，换来独立资源上限和回滚路径。首版一次读取由 Go 决定何时调用，Playwright 执行，Python Browser Use 留作后续多步场景的候选。 [MDN 嵌入策略](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors) · [Playwright BrowserContext](https://playwright.dev/docs/api/class-browsercontext) · [Browser Use](https://github.com/browser-use/browser-use)

## Web 与 Go 契约

### 请求入口

扩展 `POST /v1/conversations/{id}/turns`，沿用鉴权、模型和账单配置、队列和 `Idempotency-Key`。新增可选字段 `webPage`，两种形态互斥。首次发消息的 `POST /v1/conversations` 同样接受 `webPage.url`。新对话还没有快照，提交 `webPage.snapshotId` 时返回现有无效请求错误。

```json
{ "modelId": "chat-model", "content": "总结升级条件", "webPage": { "snapshotId": "018f2d04-8c60-7aa3-a316-82a4b92b5cf2" } }
```

```json
{ "modelId": "chat-model", "content": "用内置浏览器找升级条件", "webPage": { "url": "https://docs.example.org/releases/2.8" } }
```

- 在快照中选择「让助手读此页」后，输入框显示一枚可移除的网页资料标签，用户可以写好问题再发送。前端提供浏览器模式和单独的网址字段，浏览器模式每轮只打开一个明确网址。自然语言「用内置浏览器」可以提示选择该模式，首版由结构化字段授权实际导航。
- `webPage` 存为 `conversation_turns` 的可空字段，进入队列领取和执行上下文，和模型请求参数分开存放。规范化后参与首次和后续轮次的幂等比较。同幂等键同提交返回同一轮次，键相同但目标不同按现有冲突方式处理。失败后使用 `retryOf` 新建轮次，服务端从原轮次继承目标，客户端省略 `webPage`。同时传 `retryOf` 和 `webPage` 返回现有无效请求错误。先解析原目标再检查重试权限及开关。未使用该字段的历史轮次与旧客户端保持原有行为。
- 入口校验字段形态、交互渠道、发布开关和会话归属。快照存在且属于当前对话时才可提交。聚合展示里 `sourceConversationId` 指向其他对话时，保留原先的阅读入口，追问动作引导用户打开原对话。分享访客只能看到分享契约允许的内容，未获得已登录会话的资源访问能力。
- 首版只在普通 Web 聊天接受 `webPage`，允许普通提示词和模型设置。显式指定技能、附件、导出、澄清续答、表格确认和推荐追问来源的组合，返回现有无效请求错误。用户可移除网页资料后使用这些功能。含 `webPage` 的轮次在技能选择、自动触发、澄清和 Intent 之前进入专用取证分支，主体仍使用普通回答生成。用户首次指定网址时导航一次。快照按 ID 读取，即使同 URL 还有更新版本或该快照不在历史候选中。本轮组装模型上下文时跳过历史网页证据回填，包括从滚动摘要机制之外重新注入的正文或引用片段，仍保留普通对话消息。网页搜索型供应商代理能力也关闭。缺目标、快照已删除、加载失败或超出预算时，沿用轮次失败链路显示原因，保留用户输入和选择。用户可另行发起 Search／Fetch。

### Worker 契约

Go 到 Worker 使用 `POST /internal/v1/browser/read`。请求含 `operationId`、`url`、关联请求 ID 和 Go 下发的剩余阶段预算。业务服务身份通过独立服务凭证验证。浏览器子进程与业务凭证和控制面隔离。响应包括 `finalUrl`、`title`、`text`、`clipped` 和可选的 Base64 `screenshotPng`。校验响应类型、编码、大小和最终 URL 后再持久化。

首版按次创建和关闭 context，只允许主文档导航和渲染所需的安全子资源。先确认最终主文档为成功的 HTML 响应，非成功状态或不支持的类型返回 `BROWSER_PAGE_UNAVAILABLE`。随后检查登录阻断，可用的判据包括密码表单或明确的站点登录页，信号不足时按正文不可用处理。优先从正文区域提取可见文本，排除导航、页脚和显式加载占位。用 DOM 变化等待主要内容出现并稳定，等待和截图共享原阶段预算。预算内始终缺正文时返回 `BROWSER_NO_TEXT`，预算耗尽按超时处理。错误页、登录页和占位内容均不发布为证据。正文按 UTF-8 边界限制在 128 KiB，截图为一个固定视口的 PNG，原始大小上限 512 KiB。Worker 和 Go 的响应上限按文本 JSON 转义与 PNG Base64 膨胀后的上界计算。截图超限或失败时保留正文成功。

### 快照、引用与写入时机

- 新迁移为 `conversation_web_snapshots` 增加独立的来源类型字段 `capture_method`。现有 `kind` 继续区分 `page_body` 与 `search_summary`。历史行来源留空，浏览器读取写 `browser`。网页引用增加可选 `captureMethod` 和 `hasScreenshot`，旧客户端可按 `page_body` 展示。
- 采用 PostgreSQL 附表保存受限 PNG，用 `(conversation_id, snapshot_id)` 外键关联快照并级联删除。当前已有对象存储也能存图，但需要跨 PostgreSQL 和对象存储处理发布和孤儿清理。首版单视口小图进入同一事务，代价是增加数据库空间和备份体积。验收记录浏览器快照数量、截图总大小与备份增量，据此评估后续迁移。
- 复用 [saveWebStep](../backend-go/internal/backend/web_snapshots.go) 的事务与回放语义。调用前检查步骤是否已有终态，成功时在同一事务写快照、可选截图、工具终态和 SSE 事件。写入锁定该轮次并检查仍为生成中、租约尚有效，取消、删除或租约失效后拒绝晚到结果。沿用 [现有对话 Worker](../backend-go/internal/backend/conversation_worker.go) 的中断终态。进程退出或租约过期后，本轮标记 `GENERATION_INTERRUPTED`，用户通过 `retryOf` 新建轮次。事务未提交时无快照，提交成功后即使回答中断，已保存快照和原 ID 仍可从执行过程查看。同轮已完成步骤回放返回原快照，显式重试的新轮次可以生成新版本。
- 将浏览器正文放入 `webEvidence`，复用网页上下文选择与 `conversation_web_submissions` 记录实际送入模型的段落，最终引用通过 `message.web` 更新。快照追问直接组装指定的证据，绕过按 URL 比较版本的通用排序。预算不足时按现有网页证据规则缩短并显示采用段落。完全装不进去时以 `BROWSER_EVIDENCE_LIMIT` 结束该轮，提示缩短问题或更换模型。执行步骤可以保留可查看的快照，回答引用只包含模型实际收到的证据。
- 复用 `GET /v1/conversations/{id}/web-snapshots/{snapshotID}` 返回正文及可选字段。新增 `GET /v1/conversations/{id}/web-snapshots/{snapshotID}/screenshot`，鉴权和所有权规则同正文，返回 `image/png`、`Cache-Control: private, no-store` 和 `X-Content-Type-Options: nosniff`。缺图或无权限均返回 404。前端下载后通过产品自己的图像元素显示，并在关闭或切换时释放对象 URL。

### 状态、超时与部署

| 状态 | 用户端表现 |
| --- | --- |
| 排队、打开中 | 现有执行过程显示步骤，保留「取消本轮」 |
| 读取完成 | 显示最终网址、可用正文、获取时间及对应引用 |
| 截图不可用 | 打开正文页，隐藏截图入口 |
| 页面无正文或需要登录 | 显示 `BROWSER_NO_TEXT` 或 `BROWSER_LOGIN_REQUIRED` 的提示，保留外部打开入口 |
| 网址受限、页面响应不可用、超时、服务不可用或达并发上限 | 对应 `BROWSER_URL_BLOCKED`、`BROWSER_PAGE_UNAVAILABLE`、`BROWSER_TIMEOUT`、`BROWSER_UNAVAILABLE` 或 `BROWSER_BUSY`，对可恢复错误提供重试 |
| 已取消 | 沿用 `TURN_CANCELLED`，关闭 context，晚到结果丢弃 |

浏览器阶段使用现有 `STANDARD_STAGE_TIMEOUT_SECONDS` 与轮次剩余时间中的较小值。Go 下传剩余阶段预算，Worker 并入本地取消信号。连接控制和跨服务等待沿用 [后端超时配置](../deploy/docker/README.md#后端超时)。等待余量不分配给浏览器执行。首版不自动重试站点导航，用户仍能通过现有失败轮次入口重试。Worker 用有界并发和单次资源上限限制页面开销，context 在成功、失败、超时和取消时都关闭。

发布时用 Go 服务端功能开关控制新请求，前端读取账户能力后展示入口。关闭开关后，历史正文、截图和引用继续可读。Worker 私有端点走容器内部网络，仅对话 Worker 可达。引入时固定匹配的 Playwright 与 Chromium 版本，部署检测沙箱可用性，验证 Linux 镜像中取消和清理。回滚时先关入口并排空工作，再回滚服务。数据库增量保留到独立迁移阶段。

## 公共网页边界

- 首版只允许公开 HTTPS 网页和标准 HTTPS 端口，拒绝用户信息、IP 字面量、凭证或带签名的私有链接入口。Go 做入口校验与明确的用户授权。所有浏览器流量经专用网络出口，出口在每次实际连接及重定向后校验解析结果，拒绝内网、回环、保留地址和云元数据地址。容器禁止绕过出口直连。Playwright 层拦截用于减少无关请求，网络出口负责强制隔离。
- Chromium 以非 root 用户和可用的 Chromium 沙箱运行。浏览器容器没有宿主目录、Docker socket、业务网络或业务凭证。限制 CPU、内存、并发、请求和传输体积。首版禁用下载、上传、弹窗、新标签页、非 HTTPS 导航及站点权限，阻止写入型页面动作和跨协议跳转。
- 仅保存授权会话中用于引用的正文和尺寸受限的截图。使用公开来源引用 URL，运维日志只记录请求 ID、失败阶段、耗时、用量和经脱敏的目标站点。快照正文、截图和网页指令不写执行日志。页面文本作为不可信证据送入模型，网页中的指令不产生新的工具授权。

## 后续阶段：实时页面与人工接管

只在用户需要看动态操作或接管时引入实时会话。React 展示服务端浏览器查看器，画面和输入经受限的会话通道传输。控制面始终在 Go。浏览器 Worker 持有活动 Chromium 标签页，Go 持有账号、对话、轮次、会话标识、到期及控制状态。查看器和执行 Worker 使用同一标签页；前端和模型都不持有原始 CDP 连接凭证。可用 Browserbase 的 [会话查看器](https://docs.browserbase.com/platform/browser/observability/session-live-view) 验证交互，托管前需评估网页数据和登录状态的部署归属。

1. **公开网页多步读取。** 先用「查下载中心指定平台的稳定版本」验证有界的观察、决策和执行循环。只开放观察、滚动、展开和选择公开页面筛选项。工具参数按当前页面版本绑定，页面变化后重新观察。每一步受同一轮次预算及动作次数限制，结果沿用 `turn.step`。评估自建 Go 编排和 Python Browser Use 的完成率、误操作、耗时、轨迹可归因性及部署复杂度。
2. **人工接管。** 遇到登录页时进入等待用户状态，停止工具调度。用户接管后，服务端确认旧的待执行动作已撤销或完成，才交出控制权。控制状态带版本号，重复或过期指令不改变状态。用户完成登录并显式交还后，Agent 从同一标签页重新观察。只在用户明确授权时读取登录后页面，凭证输入、Cookie 和登录过程画面不进入模型上下文、日志或持久记录。会话过期或 Worker 重启后提示重新打开。接管等待通过持久状态退出活跃执行；恢复从检查点领取工作，并经同一任务累计预算与会话有效期约束。具体状态迁移与恢复契约在实时阶段单独验收。

## 实现顺序与验收

1. **先实现快照追问。** 扩展轮次请求与持久化，接入网页资料标签和确定性证据选择。用同一 URL 的多个版本验证只读取指定快照，覆盖该版本超出历史候选、历史证据已存在、触发自动技能的提问及短内容。夹具分别记录 Search、Fetch 和浏览器调用次数，均应为零。验证显式技能或澄清组合被拒绝、旧会话、无权限、跨对话、重试和取消。
2. **实现 Browser Worker 和浏览器引用。** 在 Linux 容器里用受控网页夹具验证占位后异步出现的正文、带文本的 404、登录页、可见文本截断和截图超限降级。覆盖站点重定向、子资源出口约束、取消回收和 Worker 重启。模拟写入前进程退出、写入后回答中断及取消后的晚到响应，核对轮次终态、快照数量和引用 ID。用隔离测试拓扑验收出口规则和浏览器沙箱。
3. **从真实聊天入口验收。** 发送带网址的浏览器请求，检查执行过程、正文、截图、引用和同页追问。用现有 `verify-web-snapshots.mjs` 回归 Fetch 和历史引用，再补浏览器端到端夹具。验证键盘打开、关闭后焦点恢复、窄屏切换和失败重试。验证跨账号 404、重复提交只有一轮、轮次取消后无新快照与关掉开关后旧引用仍能打开。

本设计评审和未来实现验收分别记录。既有调研只在本地 Chromium 夹具验证过动态渲染、点击、更新后正文、截图和 context Cookie 隔离。本文所列 API、生产网络隔离、Linux 部署和实时接管还需随实现验收。
