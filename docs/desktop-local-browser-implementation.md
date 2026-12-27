# 桌面本地模式内置浏览器实现方案

桌面本地会话中的主 Agent 可以自主调用 `local_browser_read`。Electron 在后台渲染公开网页，Go Harness 将可见正文作为本轮证据。回答引用与「执行过程」都能打开当时的网页快照。普通消息无需选择浏览器模式，后台读取保持聊天焦点。

**能力随支持版本安装即启用。** 支持该协议的桌面端和服务端始终提供浏览器能力，无需绑定项目目录、配置搜索供应商或逐页确认。禁止引入环境变量、功能开关、管理员配置或用户偏好来开启或关闭此能力。用户说「这轮不要联网」仍是本轮必须遵守的指令。工具是否可执行还取决于轮次状态、来源归属、目标是否为公开网页和剩余预算。

首版范围为公开 HTTPS 网页只读和应用内快照预览。实时标签页、登录、点击、表单提交、上传和下载留给独立设计。网页在当前设备渲染，Go 与 Runtime 继续在账号服务器运行。用于作答的公开网页摘录沿现有本机回执链上传至服务器，按现有会话与网页快照规则保存。

## 接入点与调用链

基线为桌面分支 `02cd352` 和配套后端分支 `f153ac9`。桌面正常入口由 `local-ipc.ts` 创建 `LocalHarness`，浏览器接入 `local-harness.ts` 的本机工具执行路径。后端沿用当前的主 Agent 运行、桌面调用派发和网页证据链路。 [桌面正常入口](https://github.com/zhuyinghua6961/personal-agent/blob/02cd352be4cdf4a527a6c1be44611b7fafa21087/desktop/src/local-ipc.ts#L38) · [本机调用回执](https://github.com/zhuyinghua6961/personal-agent/blob/02cd352be4cdf4a527a6c1be44611b7fafa21087/desktop/src/local-harness.ts#L284)

```mermaid
flowchart LR
    subgraph Desktop["桌面本地模式"]
        UI["React 本地聊天"]
        LH["Electron 主进程 LocalHarness"]
        B["本机浏览器读取器<br/>临时 WebContentsView"]
        V["执行过程和网页快照"]
        UI --> LH
        LH -->|"执行已认领的本机调用"| B
        B -->|"标题、最终网址、可见正文"| LH
    end
    subgraph Server["账号服务器"]
        I["Go Intent"]
        A["Go 主 Agent Harness"]
        M["Runtime 和模型"]
        W["现有 Search / Fetch"]
        C["现有本机调用与回执"]
        E["网页证据、快照和引用"]
        R["最终回答"]
        I -->|"可能需要网页取证"| A
        I -->|"普通回答"| R
        A <-->|"输入 / 结构化动作"| M
        A -->|"Search / Fetch"| W
        A -->|"local_browser_read"| C
        W --> E
        C -->|"校验回执并提交证据"| E
        E -->|"本轮证据"| A
        A -->|"结束本轮"| R
    end
    LH -->|"创建桌面本地轮次"| I
    C -->|"SSE 通知，桌面拉取并认领"| LH
    LH -->|"提交同一 callId 的回执"| C
    E -->|"按快照 ID 读取"| V
    R --> UI
```

- **Go Intent 与主循环。** 在 `turn_harness.go` 的本地模式路由旁加入网页分支。Intent 的终态为回答、当前设备支持浏览器、允许联网且现有 `Web` 意图需要读页、搜索、刷新快照或为搜索摘要补读正文时，进入主 Agent 循环。已经因文件或 MCP 进入主循环的兼容桌面轮次也能按授权使用浏览器。普通回答、澄清以及只需回看已有快照的轮次沿用现有路径。Go 的动作校验、模型工具说明和 Runtime 的 `agent_decision` 结构化 schema 同步扩展，子 Agent 与 Web、移动端、计划任务的普通轮次保留现有工具范围。 [Go 路由](https://github.com/zhuyinghua6961/personal-agent/blob/f153ac98f2b3b49fb3a0d07a4e44f56bbee1fc66/backend-go/internal/backend/turn_harness.go#L303) · [Runtime 决策契约](https://github.com/zhuyinghua6961/personal-agent/blob/f153ac98f2b3b49fb3a0d07a4e44f56bbee1fc66/agent-runtime/src/output-agent.ts#L176)
- **网页动作只由主循环派发。** 对已进入主循环且支持浏览器的本地轮次，跳过 `turn_harness.go` 中由 `search || read || fetchSnapshot` 触发的自动 `h.research`，也跳过这段路径提前产生的 `missing_key` 和快照未更新判断。将当前链接、搜索意图和已选快照来源交给主 Agent，按预算提供可用的历史正文。要刷新或补读时，Agent 可按该快照对应的来源 ID 选择 Fetch 或浏览器，也可选择 Search 或结束本轮。快照只有历史版本时，根据实际执行结果标明最新内容尚未核实。其他轮次继续使用原有自动取证路径，并遵守本轮联网许可。 [现有自动取证路径](https://github.com/zhuyinghua6961/personal-agent/blob/f153ac98f2b3b49fb3a0d07a4e44f56bbee1fc66/backend-go/internal/backend/turn_harness.go#L441)
- **版本兼容。** 已支持的 Go 版本在桌面设备的 `/v1/profile` 响应中固定声明 `localBrowserRead: true`。同样支持的桌面端在创建轮次时自动附带 `localWorkspace.browserRead: true`。这两个字段只表达协议支持。Go 将能力随该轮工作区能力快照保存，校验本机设备和轮次归属，浏览器能力独立于 `bound`、`files` 和 `commands`。旧端缺少字段时使用现有路径。后端先部署配套 Runtime，再部署 Go。新桌面端连接旧 Go 时省略新字段，旧桌面端连接新 Go 时继续使用已有工具。历史轮次续跑沿原能力快照，新的轮次重新协商。成套版本开始提供能力前要验证升级和回滚组合。 [设备与工具校验](../backend-go/internal/backend/local_workspace.go)
- **职责划分。** Go 负责来源解析、授权、轮次预算、结果验证和证据提交。Electron 的读取器只接收已授权的网址和取消信号，返回有界的页面摘录。Runtime 继续做模型适配，React 负责步骤和快照展示。复用已随桌面端分发的 Chromium，省去额外浏览器包和服务端 Browser Worker。首次读取有一次本机渲染开销，视图按需创建，回执沿既有通道提交。这个方案的部署前提是桌面三平台均通过公网出口和进程清理验收。 [Electron WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view)

## 模型动作、派发和回执

模型动作名为 `local_browser_read`，参数复用现有网页来源契约，严格接受以下两种形态之一。

```json
{"kind":"tool","tool":{"name":"local_browser_read","args":{"linkId":"<当前轮次提供的链接 ID>"}}}
```

```json
{"kind":"tool","tool":{"name":"local_browser_read","args":{"searchCallId":"<本轮已提交的搜索调用 ID>","result":1}}}
```

1. Go 从当前主 Agent 的链接目录或同轮已提交的搜索结果解析网址并检查归属。模型不能提交裸网址、额外请求头或脚本。复用初始消息、澄清回答和轮次补充指令的联网规则。将浏览器工具说明和用户提供来源的目录与搜索供应商凭证状态解耦，已有 Search 和 Fetch 继续遵循各自供应商规则。 [现有网页来源解析](../backend-go/internal/backend/agent_web.go)
2. Go 在轮次事务中保存调用与 `web_browser` 开始步骤，沿用 `agent_local_tool_calls` 和 `turn.local_tool`。模型动作保存来源 ID，派发的参数只有经校验的目标 URL。桌面按 SSE 提示拉取 `localToolCalls`，按账号、设备、会话和轮次校验，并在开导航前通过本机协议认领该调用。认领接口在持轮次锁时校验当前联网授权、有效租约、轮次状态和 `expiresAt`。已有回执直接重放。 [现有调用派发与归属校验](../backend-go/internal/backend/local_workspace.go)
3. 桌面端按 `callId` 持久记录本次调用开始和终态。重复通知共用正在进行的读取。应用崩溃后，有终态回执就重发原回执。只有开始记录且无法确认是否导航时，以 `interrupted` 回执收尾，同一 `callId` 不再发起导航。用户重试创建新轮次，由 Agent 重新决定是否读取。
4. 成功回执沿用 `POST .../instructions` 与 `X-Personal-Agent-Local-Result: 1`。必填结果为 `finalUrl`、`title`、`text`、`clipped`。Electron 按 UTF-8 和序列化后的 JSON 字节数截取，在现有 32 KiB `result` 上限内保留结构，明确标出截断。Go 以派发记录中的工具名选择严格校验，验证字段、正文、大小及最终 URL 检查规则。失败回执提供稳定错误码，结果和日志中省略令牌、请求头、Cookie 及完整查询参数。截图如需用于快照预览，先留桌面本地，正文引用独立可用。 [现有回执契约](../backend-go/internal/backend/local_workspace.go)
5. Go 使用现有 Agent 决策提交事务，在轮次仍可生成、租约有效且允许联网时，提交一次工具终态和快照，再交给现有证据选择与引用逻辑。浏览器正文按 `page_body` 存储，增加可空 `capture_method`，本机浏览器写 `desktop_browser`，通过快照与引用元数据暴露。保留现有 `page_body` 和 `search_summary` 定义，旧记录允许来源方法缺省。按 `callId` 复用已提交证据，相同回执只确认一次，冲突回执拒绝覆盖，过期、已取消或已撤回联网授权的回执不能发布快照。 [网页证据提交](../backend-go/internal/backend/agent_web.go) · [快照与引用](../backend-go/internal/backend/web_snapshots.go)

## 公开网页读取与生命周期

- **进程和会话。** 主进程每次按需创建受管的 `WebContentsView`，使用独立的非持久 session。启用 Chromium 沙箱、`contextIsolation` 和 `webSecurity`，关闭 Node 集成，页面无产品 preload 或登录态。禁用弹窗、下载、权限、客户端证书和 HTTP 认证。对页面只运行主进程维护的隔离环境提取脚本。页面文字作为不可信证据进入模型，网页内容不能授权新的浏览器、本机文件或命令操作。 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security) · [Electron Session](https://www.electronjs.org/docs/latest/api/session)
- **实际网络出口。** 浏览器 session 使用应用内受控转发代理服务主文档和渲染所需资源。只允许公开 HTTPS 标准端口，拒绝凭证 URL、签名链接和任何本机、内网、链路本地及保留地址。代理对每次新连接解析域名，检查 IPv4/IPv6 地址并连接到检查通过的实际地址，由 Chromium 正常校验目标 TLS 证书。重定向、子资源和重连沿同样规则。对 Chromium 的站点请求再限制方法和资源种类，首版只允许读取所需的 GET、HEAD 和资源，拒绝 WebSocket 及其余写入型通道。安装包验收必须证明 Chromium 无法通过代理旁路或 WebRTC 等通道直接连到被拒绝的目标。出站控制无法成立时结束该次读取并返回错误。 [Electron WebRequest](https://www.electronjs.org/docs/latest/api/web-request) · [Electron Session 代理](https://www.electronjs.org/docs/latest/api/session)
- **页面与资源限额。** 只把成功载入的 HTML 页面作为候选。在共享预算内等待主要内容出现，从渲染后页面提取可见正文，排除导航、页脚、加载占位和明确的登录阻断。非 HTML、HTTP 错误、登录阻断和没有可用正文各自结束本次读取。对每个读取实例限制文档数、重定向、请求数、传输量和正文体积，设备同时只运行一个读取。重复来源优先使用本轮已取得的证据。 [Electron WebContents](https://www.electronjs.org/docs/latest/api/web-contents)
- **预算与撤回。** Go 从现有标准阶段预算、轮次剩余时间和现有回执等待余量算出 `expiresAt`，Electron 取该截止时间和父级取消信号。导航、等待正文和提取共享预算。应用在开始执行前启动 SSE 监听，并在读取期间继续处理取消和指令变更，掉线时沿现有轮询机制重新确认调用有效性。中途收到「停止联网」时，Go 在提交指令的事务里撤销尚未发布的浏览器调用并通知桌面。Electron 收到撤销或发现调用失效后停止后续请求并关闭视图，Go 丢弃撤销后的结果。已经发出的网络请求无法撤回。应用退出、账号或服务器切换、取消、超时、崩溃、成功和失败都结束读取生命周期。 [后端超时配置](../deploy/docker/README.md#后端超时) · [处理中指令](../backend-go/internal/backend/agent_turn_control.go)

## 桌面展示和失败处理

在 `LocalTurnProcess` 沿用网络步骤展示「浏览器读取」、来源、耗时和终态。成功时回答引用与步骤均可在本地界面打开 `WebSnapshotPreview`，显示最终网址、获取时间、摘录与截断状态。因本地页面有 CSP，快照请求走固定的本机 IPC，经主进程复用现有认证代理。IPC 校验调用方为本地模式主页面，并核对本地会话、轮次和服务端快照归属。打开历史快照不访问站点。预览支持键盘关闭、焦点返回及窄屏滚动。 [现有快照组件](../frontend/user/src/WebSnapshotPreview.tsx) · [桌面本地页面 CSP](https://github.com/zhuyinghua6961/personal-agent/blob/02cd352be4cdf4a527a6c1be44611b7fafa21087/desktop/src/main.ts#L284)

| 失败类型 | 拟议错误和行为 |
| --- | --- |
| 本轮禁止联网或来源越权 | `BROWSER_NOT_ALLOWED` / `BROWSER_SOURCE_UNAVAILABLE`。停止派发该调用，Agent 可继续使用允许的已有证据。 |
| 目标或重定向受限 | `BROWSER_URL_BLOCKED`。结束该次读取，不通过其它通道重试同一个受限地址。 |
| 页面错误、登录或缺正文 | `BROWSER_PAGE_UNAVAILABLE` / `BROWSER_LOGIN_REQUIRED` / `BROWSER_NO_TEXT`。显示结果，Agent 可在权限和预算内选择其他公开来源。 |
| 资源或执行预算耗尽 | `BROWSER_LIMIT` / `BROWSER_BUSY` / `BROWSER_TIMEOUT`。结束本次调用，保留本轮用户输入供重试。 |
| 用户取消、撤回授权或应用中断 | 调用结束并关闭视图，使用现有取消、中断状态或 `BROWSER_NOT_ALLOWED`。执行过程保留终态，迟到正文不能成为引用。 |

## 调用场景与验收

| 用户场景 | 预期 |
| --- | --- |
| 查项目最新版支持的平台，官方站点靠 JavaScript 渲染 | Search 找到官方来源，Fetch 只有占位时调用浏览器。回答引用实际渲染出的兼容性表。 |
| 用内置浏览器查看用户给出的公开链接 | Agent 根据显式请求使用浏览器，回答带快照引用。已有 URL 本身不强制调用。 |
| 对比本地依赖与官网迁移指南 | Agent 读取本机依赖文件。公开指南确实需要渲染时调用浏览器，回答可以同时引用本机文件和网站。 |
| 解释语义化版本，或仅根据 README 作答 | 直接回答或只用本机文件工具，浏览器为零调用。 |
| 总结已由 Fetch 返回完整正文的官方文档 | 使用已有 Fetch 证据，浏览器为零调用。 |
| 追问已引用页面里的内容 | 使用原快照。用户需要当前版本时，再由 Agent 决定是否重新取证。 |
| 不要联网，或访问需要登录的内部后台 | 禁网轮次的 Search、Fetch、Browser 均为零调用。内部地址在出站前被拒绝，Agent 可以请用户提供可分享的导出。 |

实施验收按三段完成。

1. **先打通协议和证据。** 用模拟的本机执行器从桌面正常会话入口触发固定模型动作，验证无工作区、无搜索供应商配置和无新增环境变量时仍能调用浏览器。覆盖旧版客户端与服务端、错误来源、跨轮次、跨设备、重复 SSE、重复回执、冲突回执、进程重启、租约接管、取消及处理中撤回联网授权。核对一个成功调用只有一份快照，失败或撤回后没有新引用。
2. **再验收 Electron 和公网出口。** 用可控网页覆盖主文档错误、异步正文、重定向、子资源、不可访问目标、代理旁路、权限阻断、内存会话隔离、连接关闭和限额。记录 macOS、Windows、Linux 安装包实际结果。在当前调研中，仅 macOS 的未挂载视图、动态正文渲染、隔离环境提取和非持久 session 已做过独立验证。
3. **最后从实际聊天走完整链路。** 用成对的静态页和动态页验证浏览器零调用与实际调用，核对答案引用、快照回放和错误提示。在搜索供应商已配置时，分别让 Intent 选择读页、搜索、刷新或补读快照，并让模型选择直接回答或仅调用浏览器。断言自动 `h.research`、Search 和 Fetch 均为零调用。纯历史快照回放断言三类联网工具均为零调用。用禁止联网的版本确认零外部请求。在至少一个真实模型路径验证 Agent 既能选择调用，也能在已有足够证据时结束。完成键盘、焦点、窄屏及三平台安装包验收后，成套版本交付即带此能力。
