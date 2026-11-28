# Personal Agent 后端技术设计

本文定义首期的鉴权、模型目录和 LLM 流式接口，并约定云端会话与多设备同步的接口。首期先验证「登录后选择模型并获得流式回复」，随后接入会话持久化和账号级事件流。

账号运营、在线发布模型配置和站内公告的接口见 [管理后台设计](admin-console-design.md)。

## 服务与技术选型

| 服务 | 职责 | 选型 |
| --- | --- | --- |
| `backend` | 面向客户端的 HTTP API，校验用户身份，转发模型请求。云端会话阶段由它管理会话、生成任务和设备订阅 | Node.js LTS、TypeScript、Hono、`jose` |
| `agent-runtime` | 读取供应商配置，维护模型目录，选择供应商适配器，将模型响应转换为项目自己的流式事件 | Node.js LTS、TypeScript、Hono、Vercel AI SDK Core |
| 托管身份服务 | 登录、令牌签发、刷新和签名密钥发布 | 支持 OIDC 和 JWT access token，具体供应商待选 |
| PostgreSQL | 云端会话阶段保存会话、消息、生成任务和账号事件 | 两个微服务独立部署，数据库由 `backend` 管理 |

客户端通过 HTTPS 调用 `backend`。`agent-runtime` 仅开放私网接口，服务间流量使用 TLS，首期通过部署配置注入的独立 Bearer token 认证。用户 access token 只交给 `backend`。首期接支持 OpenAI 兼容 Chat Completions 协议的供应商，接入其他协议时在 Runtime 内增加对应适配器。[AI SDK 文档](https://ai-sdk.dev/docs/ai-sdk-core/generating-text)

## 供应商与模型配置

首期由 `agent-runtime` 在启动时读取部署指定的 YAML。管理后台上线时，这份 YAML 用于初始化可在线发布的配置。下面是配置示例，模型名应按所选供应商的实际目录填写。

```yaml
providers:
  - id: openai
    name: OpenAI
    protocol: openai-compatible
    baseUrl: https://api.openai.com/v1
    apiKey: "${OPENAI_API_KEY}"
    models:
      - id: gpt-4.1-mini
        upstreamModel: gpt-4.1-mini
        name: GPT-4.1 mini
        enabled: true

  - id: qwen
    name: 通义千问
    protocol: openai-compatible
    baseUrl: https://dashscope.aliyuncs.com/compatible-mode/v1
    apiKey: "${DASHSCOPE_API_KEY}"
    models:
      - id: qwen-plus
        upstreamModel: qwen-plus
        name: Qwen Plus
        enabled: true
```

- 对外的 `modelId` 由配置中的供应商 ID 和模型 ID 组成，例如 `qwen/qwen-plus`。`upstreamModel` 是发送给供应商的实际名称。修改展示名称时保留 `modelId`，替换模型身份时分配新 ID。
- `baseUrl` 是可信部署配置里的供应商 API 根地址，设为 HTTPS URL，由适配器拼接请求路径。`apiKey` 支持 `${ENV_VAR}` 引用，也可由密钥管理器渲染到私有配置文件。仓库中的示例只写环境变量引用。
- 启动时检查协议、URL、重复 ID 和启用模型所需的密钥。模型目录只返回已启用的条目。请求体只接受 `modelId`，供应商地址和密钥只留在 Runtime。
- 每轮独立选择模型。客户端可以默认选中上一轮的模型，服务端按本轮 `modelId` 调用。上游失败时返回该模型的错误，用户可以重新选模型发起新一轮。

## 首期对外接口

所有 `/v1` 接口要求 `Authorization: Bearer <access_token>`。`backend` 使用身份服务的 JWKS 校验签名，验证配置的 `iss`、API `aud`、令牌有效期和 `sub`，并按固定的签名算法白名单验签。API audience 与客户端登录的 ID token audience 分开配置。首期使用单一签发方，以 `sub` 作为用户标识。用户身份始终取自已验证的令牌。[JWT 安全实践](https://www.rfc-editor.org/rfc/rfc8725)

| 方法和路径 | 契约 |
| --- | --- |
| `GET /v1/me` | `200` 返回 `{"id":"user_123"}`，可用于登录后确认当前身份 |
| `GET /v1/models` | `200` 返回 `{"models":[{"id":"qwen/qwen-plus","name":"Qwen Plus","providerId":"qwen","providerName":"通义千问"}]}` |
| `POST /v1/chat/stream` | 接收 `modelId` 和按时间排序的文本消息数组，通过 SSE 返回该次回复 |

### 流式请求

```json
{
  "modelId": "qwen/qwen-plus",
  "messages": [
    { "role": "user", "content": "我周六想在杭州徒步。" },
    { "role": "assistant", "content": "你希望走多长的路线？" },
    { "role": "user", "content": "大概五公里。" }
  ]
}
```

请求为 `application/json`。`messages` 接受 1 至 50 条非空文本消息，角色为 `user` 或 `assistant`，最后一条必须是 `user`。请求体上限为 128 KiB。首期由发起设备带上历史，客户端使用带 Bearer token 的 `fetch` 读取 SSE 响应。该连接关闭时，取消请求沿 `backend` 和 `agent-runtime` 传给供应商。

服务端在开始串流前完成鉴权、参数校验和模型查找。成功进入流式阶段时返回 `200` 和 `Content-Type: text/event-stream`，事件的 `data` 为 JSON。

| 事件 | 数据示例 | 客户端行为 |
| --- | --- | --- |
| `delta` | `{"text":"可以考虑"}` | 按到达顺序追加文本 |
| `done` | `{"usage":{"inputTokens":42,"outputTokens":19}}` | 标记生成完成。供应商未返回完整 token 用量时，`usage` 为 `null` |
| `error` | `{"code":"UPSTREAM_ERROR","message":"模型暂时不可用","requestId":"req_123"}` | 标记生成失败，已经收到的内容可显示为未完成 |

服务端主动结束流时发送一个 `done` 或 `error` 终止事件。连接在终止事件之前断开时，客户端将本次回复标记为中断。流式通道建立后，上游错误使用 `error` 事件，已发送的 HTTP 状态保持 `200`。SSE 响应禁用缓存和代理缓冲。

### HTTP 错误

建立流式通道之前使用 JSON 响应。结构为 `{"error":{"code":"MODEL_NOT_FOUND","message":"模型不可用","requestId":"req_123"}}`。客户端按 `code` 决定行为。

| HTTP 状态 | 错误码 | 场景 |
| --- | --- | --- |
| `400` | `INVALID_REQUEST` | 请求字段或消息格式无效 |
| `401` | `UNAUTHENTICATED` | access token 缺失、过期或无效 |
| `404` | `MODEL_NOT_FOUND` | 模型不存在或已停用 |
| `413` | `PAYLOAD_TOO_LARGE` | 超过请求体大小上限 |
| `502` | `UPSTREAM_ERROR` | Runtime 或模型供应商调用失败，包括供应商鉴权失败 |
| `504` | `UPSTREAM_TIMEOUT` | Runtime 或模型供应商调用超时 |

`backend` 在响应头返回 `X-Request-Id`，并将其透传到 Runtime，用于关联两个服务的日志。客户端错误信息使用项目定义的错误码和文案。常规日志记录请求 ID、模型 ID、状态、耗时和可用的用量数据，避免写入令牌、密钥和对话正文。

## 服务间接口

| 方法和路径 | 契约 |
| --- | --- |
| `GET /internal/v1/models` | 从 Runtime 配置派生模型目录，响应结构与对外模型列表一致 |
| `POST /internal/v1/llm/stream` | 接收 `modelId` 和 `messages`，返回相同的 `delta`、`done`、`error` 事件 |

`backend` 带上服务间 Bearer token 和 `X-Request-Id` 调用这两个接口。服务间认证失败映射为对外的 `502 UPSTREAM_ERROR`。云端会话阶段，后台生成任务继续调用同一条 Runtime 接口，由 `backend` 从已保存的历史组装 `messages`。

## 云端会话与多设备同步

此阶段使用独立的会话接口。`POST /v1/chat/stream` 作为首期验证接口，其回复由发起设备接收。支持云端同步的客户端使用下列接口，生成任务的生命周期由 `backend` 管理。

| 方法和路径 | 契约 |
| --- | --- |
| `POST /v1/conversations` | 接收 `{}` 或 `{"title":"周末徒步"}`，`201` 返回会话 `{id,title}` |
| `GET /v1/conversations` | `200` 返回 `{"conversations":[...],"lastEventId":"41"}`。会话摘要含 `id`、`title`、`updatedAt`，按最近更新时间倒序排列 |
| `GET /v1/conversations/{id}` | `200` 返回 `{conversation,messages,lastEventId}`。消息按写入顺序排列，包含 `id`、`turnId`、`role`、`content`，助手消息额外含 `modelId` 和 `status` |
| `POST /v1/conversations/{id}/turns` | 携带 `Idempotency-Key`，请求 `{"content":"大概五公里。","modelId":"qwen/qwen-plus"}`，`202` 返回 `{turnId,userMessageId,assistantMessageId}` |
| `GET /v1/events?after=41` | 订阅当前账号的 SSE 事件，从指定事件 ID 之后补发，再持续推送新事件 |

会话读取和写入都按令牌中的用户标识校验所有权。会话不存在或不归当前用户所有时返回 `404 CONVERSATION_NOT_FOUND`。助手消息状态为 `queued`、`generating`、`completed` 或 `failed`。每个会话同一时间最多有一轮排队或正在生成的任务，并发提交新一轮返回 `409 TURN_IN_PROGRESS`。服务端先处理幂等重试。同一用户在同一会话下重复提交相同幂等键和请求体时，返回原来的 `202` 和同一组 ID。相同键带不同请求内容返回 `409 IDEMPOTENCY_CONFLICT`。

账号事件的 SSE `id` 是该账号内按提交顺序递增的十进制整数字符串。生成事件通过 `conversationId` 归属会话，通过 `turnId` 和 `assistantMessageId` 归属本轮回复。

| 事件 | 数据字段 |
| --- | --- |
| `conversation.created` | `conversation` 会话摘要 |
| `turn.queued` | `conversationId`、`turnId`、`userMessageId`、`content`、`assistantMessageId`、`modelId`、`updatedAt` |
| `turn.started` | `conversationId`、`turnId`、`assistantMessageId` |
| `message.delta` | `conversationId`、`turnId`、`assistantMessageId`、`text` |
| `turn.completed` | `conversationId`、`turnId`、`assistantMessageId`、`updatedAt` |
| `turn.failed` | `conversationId`、`turnId`、`assistantMessageId`、`updatedAt`、`error`（含 `code` 和 `message`） |

1. **A 提交。** `backend` 在一个数据库事务内写入用户消息、待生成的助手消息、生成任务和 `turn.queued` 事件，然后返回 `202`。后台任务读取已提交的记录，由任务执行者调用 Runtime。
2. **A、B 同时接收。** 后台任务将增量文本短批次写入 PostgreSQL，每批在同一事务更新消息正文并写入事件。两台设备接收同一份已提交事件，B 在会话列表里也可收到新会话和更新时间。发起设备断开时，后台任务继续运行。
3. **B 断线后恢复。** 初次同步时从会话列表快照的 `lastEventId` 建立账号订阅。打开会话详情时暂存该会话的实时事件，详情加载后只应用晚于详情快照游标的暂存事件。断线后从账号流最后一次已应用的事件 ID 重连，按 ID 去重。服务端接受 `after` 查询参数或 `Last-Event-ID` 请求头，两者同时出现时以请求头为准。游标早于服务器保留范围时返回 `410 CURSOR_EXPIRED`，客户端重新获取快照并建立订阅。[SSE 规范](https://html.spec.whatwg.org/multipage/server-sent-events.html)

## 首期验收

- 未登录时无法读取模型目录或发起生成。有效令牌能通过 `/v1/me` 确认身份。
- 配置两家启用的供应商后，目录同时返回两家的模型。用相同历史分别选择两个 `modelId`，请求到达各自配置的 `baseUrl` 和 `upstreamModel`。
- 客户端收到有序的文本增量和终止事件。未知模型、供应商失败和断开连接分别符合上述契约。
