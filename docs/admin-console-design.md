# Personal Agent 管理后台设计

管理后台覆盖账号、模型配置、站内公告和操作审计。普通用户继续在助手界面选择已发布的模型、查看公告。管理后台的开发从现有鉴权和 LLM 接口开始，账号和运营数据先落 PostgreSQL，云端对话可以独立推进。原有服务接口见 [后端技术设计](llm-auth-api-design.md)。

## 应用与权限

管理界面放在 `frontend/admin-vue`，作为独立的 Web 入口。`backend-go` 提供 `/v1/admin/*` 并管理 PostgreSQL，`agent-runtime` 负责加载已发布的模型配置、解析密钥和调用供应商。两套界面共用身份服务，仍各自使用 OIDC 客户端和 API audience。用户端启动授权，身份服务呈现用户名、密码和数字验证码。用户端回调读取 `GET /v1/session/destination`，Go 按数据库角色返回站点和站内目标。进入后台时，通过同一 SSO 会话完成后台客户端的 OIDC 回调。直接访问后台时由统一入口接管，并恢复角色可访问的站内路径。托管环境的认证策略和 MFA 在身份服务配置。

管理 API 每次请求同时检查令牌的管理 API audience、受信的后台客户端标识，以及 PostgreSQL 中的账号状态和角色。普通客户端的令牌只用于用户接口。首次所有者由部署初始化时指定。涉及所有者角色或状态的并发修改在数据库内串行处理，确保至少保留一位启用的所有者。

| 权限 | `user` 普通用户 | `operator` 运营管理员 | `owner` 所有者 |
| --- | --- | --- | --- |
| 使用助手和阅读公告 | 有 | 有 | 有 |
| 查询账号列表和状态 | － | 有 | 有 |
| 邀请、停用、恢复账号和修改角色 | － | － | 有 |
| 查看模型及发布记录，密钥只显示是否已配置 | － | 有 | 有 |
| 编辑和测试模型草稿、发布、回滚和更新密钥 | － | － | 有 |
| 编辑、发布和撤回公告 | － | 有 | 有 |
| 查看管理操作审计 | － | － | 有 |

侧栏为「账号」「模型配置」「站内公告」「操作日志」，入口按权限显示。账号页展示列表和详情，模型页展示当前版本、草稿和发布历史，公告页展示列表、编辑和预览。

## 账号管理

身份服务管理邮箱验证、凭证和找回密码。`backend` 按已验证令牌的 `sub` 建立本地账号记录，首次登录默认创建 `active` 用户。邮箱作为来自身份服务的展示和搜索字段，账号 ID 继续使用前一份设计定义的 `sub`。普通用户接口也检查账号状态，已停用的账号用原有令牌发起新请求会收到 `403 ACCOUNT_SUSPENDED`。

所有者可以邀请用户、停用或恢复账号，以及设置管理员角色。邀请创建后由后台任务调用身份服务，页面显示 `pending`、`sent`、`accepted`、`expired` 或 `failed`。身份服务确认接受邀请后更新邀请状态，受邀用户首次登录时建立普通用户账号。管理员角色通过独立操作授予。用户注册入口继续由身份服务控制。

| 接口 | 请求与响应 |
| --- | --- |
| `GET /v1/admin/me` | `200` 返回 `{id,email,role}`，供后台初始化 |
| `GET /v1/admin/accounts` | 支持 `q`、`status`、`role`、`cursor`、`limit`，返回账号分页 |
| `GET /v1/admin/accounts/{id}` | `200` 返回 `{id,email,role,status,createdAt,lastLoginAt,revision}` |
| `POST /v1/admin/account-invitations` | 提交 `{email}`，返回 `202 {id,status}`。对同一邮箱已有未完成邀请时返回已有记录 |
| `GET /v1/admin/account-invitations/{id}` | `200` 返回 `{id,email,status,createdAt}` |
| `PATCH /v1/admin/accounts/{id}` | 提交 `{revision,status?,role?,reason}`，返回更新后的账号。状态为 `active` 或 `suspended` |

停用保留账号和会话数据。停用生效后拒绝新请求与重连。已建立的流在首版按原请求生命周期结束。账号页面显示邮箱、角色、状态和最近登录时间。`lastLoginAt` 来自身份服务的登录记录，缺少记录时为 `null`。管理 API 的数据范围限于账号元数据。

## 模型配置

保留现有 YAML 字段和稳定的 `modelId`。启用管理后台时，用部署指定的 YAML 初始化第一份配置。后续由 `backend` 保存草稿、不可变的已发布版本和当前版本指针，`agent-runtime` 按版本从私网接口加载配置。实现时沿用现有 `protocol`、`baseUrl`、`upstreamModel` 和 `enabled` 字段。

- **编辑。** 所有者可以增加供应商、设置自定义 `baseUrl`、添加模型和切换启用状态。协议可选 OpenAI Chat Completions（`openai-compatible`）或 OpenAI Responses（`openai-responses`）。两种协议可在同一版本发布。浏览器提交配置时用各条目的稳定 ID，保存草稿用 `revision` 避免覆盖其他管理员的更新。
- **推理强度。** 管理员在供应商上选择一次 API 协议。目录添加和手动添加的模型都在保存草稿时按上游模型 ID 识别能力。Runtime 优先读取目录中明确声明的 `capabilities.reasoning` 或 `supported_reasoning_efforts`，再应用已验证的供应商和模型规则。发布版本记录识别结果，用户可在对话中选择当前模型支持的档位或沿用供应商默认值。
- **密钥。** 配置版本只保存版本化的密钥引用。提交新 API Key 后写入密钥管理器，Runtime 使用部署身份解析。管理界面只收到 `hasApiKey`，管理 API 和审计都省略密钥及引用。密钥与供应商及 HTTPS 源绑定。修改供应商源时需为新源配置密钥。已有 YAML 密钥在导入时转换为引用。
- **测试。** Runtime 使用草稿版本对指定模型发起一次固定输入、低用量且有超时的调用。测试结果只返回成功状态、耗时和归一化错误码。测试与正式调用使用同一出站网络策略。禁止重定向，生产默认仅访问公网 HTTPS 供应商地址，连接时检查实际目标地址。私有端点由部署侧显式授权。
- **发布。** 发布时校验协议、模型 ID、上游地址和密钥引用，要求当前草稿版本与发布请求中的 `revision` 一致。校验成功后在同一事务创建版本、更新当前版本指针并写审计。发布响应返回生效的 `versionId`。
- **回滚。** 选择历史版本，重新校验其中仍启用的供应商和密钥引用，再发布一份内容与目标版本一致的新版本。回滚也是一次有审计记录的发布。

模型列表和新生成请求各自在开始时读取 PostgreSQL 中的当前 `versionId`。Runtime 读取指定版本并可按版本缓存。云端会话阶段，`backend` 在接受一轮生成时记录 `versionId`，后台任务按记录调用 Runtime。旧版本及其密钥引用需要保留至使用该版本的任务结束，回滚还要求相应密钥仍有效。用户侧 `GET /v1/models` 和 `POST /v1/chat/stream` 的结构保持原设计。用户选中模型后如果赶上该模型下线，生成接口按现有契约返回 `404 MODEL_NOT_FOUND`，界面刷新目录并请用户重新选择。

| 接口 | 请求与响应 |
| --- | --- |
| `GET /v1/admin/model-config` | `200` 返回 `{activeVersionId,activeConfig,draft}`。`draft` 包含 `revision` 与配置，供应商只返回 `hasApiKey` |
| `POST /v1/admin/model-config/draft/discover` | 所有者提交 `{revision,providerId,baseUrl,apiKey?}`，`200` 返回 `{models}`。省略密钥时使用同供应商 ID 与同源的已存密钥。发现只读取目录 |
| `PUT /v1/admin/model-config/draft` | 提交 `{revision,providers,credentials?}`，`200` 返回脱敏草稿。`credentials` 可按供应商 ID 传新密钥。省略新密钥时，供应商源和 ID 保持一致即沿用已配置的密钥 |
| `PUT /v1/admin/model-config/draft/providers/{id}/credential` | 提交 `{revision,apiKey}`，`200` 返回新草稿 `revision` 和 `hasApiKey` |
| `POST /v1/admin/model-config/draft/tests` | 提交 `{revision,modelId,thinkingEffort?}`，`200` 返回 `{ok,latencyMs,errorCode?}` |
| `POST /v1/admin/model-config/publish` | 提交 `{revision,expectedActiveVersionId,reason}`，`201` 返回 `{versionId,publishedAt}` |
| `GET /v1/admin/model-config/versions` | 返回版本分页，摘要含 `versionId`、`publishedAt`、`publishedBy`、`reason`、`rollbackOf` |
| `POST /v1/admin/model-config/rollback` | 提交 `{targetVersionId,expectedActiveVersionId,reason}`，`201` 返回新版本 ID |

私网接口中，现有 `GET /internal/v1/models` 增加 `configVersionId` 查询参数，`POST /internal/v1/llm/stream` 在请求体增加 `configVersionId`。`backend` 向 Runtime 开放 `GET /internal/v1/model-config/versions/{versionId}`，返回只读版本及密钥引用，通过独立的服务身份限定访问。草稿测试通过 Runtime 的 `POST /internal/v1/model-config/tests`，接收待测试模型的配置与密钥引用，由 `backend` 先按 `revision` 取出该模型。上线管理后台后这两条用户流量路径均指定版本，旧的 YAML 开启方式仍可用于独立验证首期 LLM 接口。

模型发现通过 Runtime 的 `POST /internal/v1/model-config/discover` 使用供应商 API 根路径下的 `GET /models`，沿用供应商出站策略。支持 `has_more` 与 `after`、`next_cursor` 与 `cursor`，以及指向同源同路径的下一页链接。目录最多读取 50 页、10,000 个不同模型，每个供应商仍最多配置 200 个模型。目录刷新保留草稿内的选择和配置。无目录、空结果、鉴权错误或超时时，草稿可以继续手动编辑。

## 站内公告

首版面向所有已登录用户。公告支持标题、纯文本正文、立即发布或指定生效时间，以及可选的到期时间。所有时间以 ISO 8601 UTC 传输，界面按当前设备时区展示。公告记录状态为 `draft`、`published` 或 `withdrawn`。`scheduled`、`live` 和 `expired` 是后台依据 `published` 及生效时间窗口计算的展示状态。

运营人员可以保存草稿、预览、发布和撤回。发布后保留该条正文和阅读记录。需要更正正文时创建新公告，并按需撤回原公告。客户端按 `startsAt` 倒序显示当前有效公告，可以在对话界面展示最新未读的一条。用户主动确认后记录阅读状态，同一账号的各设备在下一次拉取时看到一致的已读状态。

| 接口 | 请求与响应 |
| --- | --- |
| `GET /v1/admin/announcements` | 支持 `status`、`cursor`、`limit`，返回分页，含正文、排期和 `revision` |
| `POST /v1/admin/announcements` | 提交 `{title,body}`，`201` 返回公告草稿 |
| `PATCH /v1/admin/announcements/{id}` | 提交 `{revision,title?,body?}`，`200` 返回更新后的草稿 |
| `POST /v1/admin/announcements/{id}/publish` | 提交 `{revision,startsAt?,endsAt?}`，`200` 返回已发布公告。省略 `startsAt` 表示立即生效 |
| `POST /v1/admin/announcements/{id}/withdraw` | 提交 `{revision,reason}`，`200` 返回已撤回公告 |
| `GET /v1/announcements` | `200` 返回有效公告分页，每条含 `id`、`title`、`body`、`startsAt`、`endsAt`、`readAt` |
| `PUT /v1/announcements/{id}/read` | `200` 返回 `{readAt}`。同一用户和公告重复调用时返回首次阅读时间 |

生效时间窗为 `startsAt <= now < endsAt`，`endsAt` 为空表示持续有效。`readAt` 为空表示未读，确认不可见的公告返回 `404 ANNOUNCEMENT_NOT_FOUND`。客户端在登录、回到前台或打开公告列表时刷新。公告的显示与阅读通过自己的接口完成，便于在现有会话事件流上线前交付。

## 数据、错误和审计

| PostgreSQL 数据 | 关键约束 |
| --- | --- |
| `accounts`、`account_invitations` | `accounts.id` 对应 `sub`，角色和状态由 `backend` 管理 |
| `model_config_draft`、`model_config_versions`、`model_config_active` | 草稿有修订号，发布版本不可变，当前版本指针在事务中更新 |
| `announcements`、`announcement_reads` | 阅读记录以 `(account_id, announcement_id)` 为唯一键 |
| `admin_audit_events` | 追加写入，记录操作者、动作、目标、时间、结果、请求 ID 和允许记录的字段变化 |

分页列表统一返回 `{items,nextCursor}`，没有下一页时 `nextCursor` 为 `null`。管理 API 沿用 `{error:{code,message,requestId}}`。常见错误包括 `401 UNAUTHENTICATED`、`403 FORBIDDEN`、`403 ACCOUNT_SUSPENDED`、`409 REVISION_CONFLICT`、`409 LAST_ACTIVE_OWNER` 和 `409 INVALID_STATUS_TRANSITION`。发生修订冲突时，页面重新加载当前数据后再保存。

`GET /v1/admin/audit-events` 按 `actorId`、`action`、`targetId` 和时间范围查询。账号状态及角色变更、模型发布与回滚、公告发布与撤回的成功审计与业务数据在同一数据库事务写入。模型测试与密钥变更也记录操作者、供应商和结果。审计数据采用字段白名单，内容限于操作元数据。

## 实施与验收

1. **账号与权限。** 接入本地账号状态、管理员权限和审计。验证普通用户无法调用管理 API，停用账号无法用旧令牌发起新请求，最后一位所有者受保护。托管身份服务仍待选，选型时确认管理端 MFA、独立 audience 和邀请接口。
2. **模型配置。** 从 YAML 导入初始版本，接通草稿、测试、发布和回滚。验证发布后用户能看到新模型，正在生成的对话继续使用原版本，历史版本可在密钥有效时回滚，接口和审计中查不到密钥。
3. **站内公告。** 接通草稿、排期、撤回和用户已读。验证排期前不可见、生效后可见、到期和撤回后移出列表，以及 A 设备读过后 B 设备刷新能看到已读状态。
