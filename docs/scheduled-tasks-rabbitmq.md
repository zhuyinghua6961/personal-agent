# Personal Agent 定时任务与 RabbitMQ 架构设计

版本 1.0 · 2026-12-05 · 基于 dev 74b66ad · 实施方案（待实现）

## 1. 建设目标与范围

将 Personal Agent 从用户主动发起对话扩展为可以在指定时间主动执行任务的个人助手。用户可以通过自然语言或任务管理页创建定时任务，指定模型、执行时间、时区以及结果交付对话。任务执行重用现有 Intent、Harness、内置工具、上下文预算、网页快照、执行轨迹和模型用量统计。

本次引入 RabbitMQ，形成统一的异步任务派发机制。PostgreSQL 保存业务状态和调度计划，RabbitMQ 负责分发可执行任务，Go Worker 负责执行，Agent Runtime 负责与模型和供应商交互。用户在线与离线时均可生成结果。

### 1.1 首版交付

| 能力 | 首版范围 |
| --- | --- |
| 创建任务 | 自然语言识别、表单创建、编辑并预览未来三次运行 |
| 时间 | 一次性、每天、每周、每月、固定时间间隔及 IANA 时区 |
| 管理 | 启用、暂停、恢复、立即运行、取消单次运行、删除、运行历史 |
| 执行 | 指定模型及思考配置，自动编排 Search、Fetch、基础工具等现有 Harness 能力 |
| 交付 | 写入指定对话，支持查看报告、来源与完整运行记录 |
| 可靠性 | 持久化、事务 Outbox、消费幂等、任务租约、限次重试、失败恢复 |
| 运维 | 服务状态、队列积压、失败记录、审计、部署和回滚 |

第二阶段扩展邮件通知、条件触发策略、任务模板和更细的调度额度，以及按需将附件解析等后台工作迁移至同一消息基础设施。语音入口可继续使用现有 ASR 将口述任务转为文本。

## 2. 现有系统与改造范围

当前 Go API 在接受用户消息时调用 `prepareTurn` 校验模型及提示词配置，再通过 `queueTurn` 在 PostgreSQL 事务内写入轮次、两条对话消息和账号事件。Conversation Worker 每约 200ms 尝试领取任务，使用 `FOR UPDATE SKIP LOCKED` 和租约恢复状态。数据库约束保证同一对话至多有一个 queued/generating 轮次。执行完成通过 `finishLocked` 更新状态并记录事件，前端使用现有事件流恢复对话。

| 现有代码 | 改造方向 |
| --- | --- |
| `backend-go/internal/backend/conversations.go` | 将轮次提交逻辑同时提供给交互式 API 和定时执行模块，提交事务同步写 Outbox |
| `backend-go/internal/backend/conversation_worker.go` | 增加按 turn ID 领取的 RabbitMQ 消费入口，复用 generateTurn、状态恢复和轨迹 |
| `backend-go/internal/backend/conversation_context.go` | 沿用证据前缀复用、压缩和上下文窗口，为任务专属执行对话组装上下文 |
| `backend-go/internal/backend/turn_harness.go` | 执行计划、工具和结果证据沿用现有逻辑 |
| `backend-go/internal/backend/model_calls.go` | 通过 turn ID 关联 run ID，统计每次任务实际支出 |
| `backend-go/internal/backend/account_mail.go` | 后续邮件投递复用现有 SMTP 配置与凭据管理 |
| `frontend/user/src/conversations.ts` | 扩展账号事件和对话内任务结果卡片 |
| `deploy/docker/compose.yaml` | 增加 RabbitMQ、Scheduler、Outbox Publisher 等进程配置 |

## 3. 目标架构

```mermaid
flowchart LR
    U["React 用户端"] --> API["Go API"]
    A["Vue 管理端"] --> API
    API --> DB[("PostgreSQL")]
    S["Go Scheduler"] --> DB
    P["Outbox Publisher"] --> DB
    P --> MQ["RabbitMQ"]
    MQ --> D["Scheduled Run Dispatcher"]
    MQ --> W["Conversation Worker"]
    MQ --> N["Result Delivery Worker"]
    D --> DB
    W --> DB
    W --> R["TypeScript Agent Runtime"]
    R --> T["模型与内置 Tools"]
    N --> DB
    API --> EV["账号事件 / SSE"]
    EV --> U
    N -.第二阶段.-> M["SMTP"]
    DB --- O["MinIO 文件与证据"]
```

图中 PostgreSQL 的 MinIO 连接表示数据库保存文件和证据相关元数据、MinIO 保存相应对象。网页正文快照当前继续使用已有 PostgreSQL 表。

### 3.1 模块职责

| 模块 | 职责 |
| --- | --- |
| Go API | 管理任务定义和用户权限，接受手动运行、暂停和编辑；提供历史、预览和结果查询 |
| Scheduler | 从数据库找出到期计划，计算未来执行时间，创建运行实例和 Outbox；处理错过及重叠运行 |
| Outbox Publisher | 领取待发布记录、发送 AMQP 消息、处理 confirm 和退回、重连与发布重试 |
| Scheduled Run Dispatcher | 消费 run ID，校验任务执行权和运行快照，创建可供 Worker 执行的实际轮次 |
| Conversation Worker | 接收 turn ID，领取轮次租约，执行 Intent、Harness 和模型，记录结果及相关事件 |
| Result Delivery Worker | 以 run ID 为幂等标识将已有结果投递到目标对话，管理失败恢复 |
| PostgreSQL | 任务定义、每次运行、业务队列状态、Outbox、投递记录、对话及执行证据 |
| RabbitMQ | 短消息派发、背压、消费确认和接收消息的持久化 |
| Redis | 复用现有会话与提示词服务 |
| Runtime | 模型协议、官方内置工具调用、流式响应和模型用量 |

首版可以使用同一 Go 代码库和后端镜像，按命令或进程角色运行 Scheduler、Publisher 和消费者。Scheduler 与 Publisher 可放入同一部署进程，各自维护生命周期。Scheduled Run Dispatcher 和 Result Delivery Worker 可以作为后台进程的两个独立消费循环。随着吞吐增长，再分离部署并独立配置副本数。

### 3.2 模块接口

- 调度计划模块提供时间表达式校验、下一次执行时间、未来 N 次预览与到期处理。统一 UTC 时钟注入和 IANA 时区解释。
- 任务运行模块提供创建运行、领取运行、关联轮次、完成运行与显式重跑。维护运行身份、状态迁移、重叠及权限规则。
- 轮次提交模块复用现有模型校验、用户偏好快照、轮次持久化和账户事件，面向交互触发和 Scheduler 触发提供同一提交行为。
- 消息传输模块封装 RabbitMQ 连接生命周期、消息编解码、发布确认、消费者 QoS 和重连。业务状态迁移由各业务模块负责，方便本地使用真实 RabbitMQ 或测试 Adapter。
- 结果交付模块根据 run ID 和 destination ID 读取已有执行结果、完成幂等投递及记录交付状态，后续增加 SMTP Adapter。

## 4. 调度语义

### 4.1 时间表达式

内部使用结构化 ScheduleSpec，日历计划在用户选定时区计算，执行时间以 UTC 持久化，页面同时展示任务时区及浏览器本地时间。

```json
{
  "type": "cron",
  "expression": "0 8 * * *",
  "timeZone": "Asia/Shanghai"
}
```

用户界面优先使用「一次」「每天」「每周」「每月」「每隔」的编辑器。高级模式可输入标准五段 Cron，后端使用 robfig/cron/v3 校验并计算 Next。间隔任务以计划锚点为基准，避免 Worker 执行时间累积造成漂移。一次性任务使用明确 UTC instant 与原 IANA 时区。

| 类型 | 示例 | 内部字段 |
| --- | --- | --- |
| once | 2026-12-06 15:00 北京时间 | runAt |
| cron | 每天 08:00 | expression + timeZone |
| cron | 每周一 09:00 纽约时间 | expression + timeZone |
| interval | 每 4 小时 | anchorAt + intervalSeconds |

夏令时跳过不存在的当地时刻，重复出现的墙上时钟时间默认仅触发一次（优先较早 instant），由应用日历计算封装补足库行为并测试。每月 31 日在没有 31 日的月份跳过。最短间隔首版建议 5 分钟，默认任务时区继承账号或浏览器时区，创建成功后存为固定配置。修改时区必须重新预览和计算 next_run_at。

### 4.2 状态与策略

| 策略 | 首版建议值及含义 |
| --- | --- |
| 重叠运行 | 同任务至多一个 queued、dispatching、ready 或 running 实例。自动触发重叠时记录 skipped，手动触发返回当前实例及冲突状态 |
| 错过计划 | 恢复时只补最近一期，且计划时间距当前不超过 1 小时。其他错过实例以有限摘要记录 |
| 一次性任务 | 一次消费计划时刻，终止后进入 completed 或 failed；允许用户显式重跑并保留原记录 |
| 手动运行 | 使用独立触发身份与请求幂等键，保持原自动执行时间。暂停的任务仍可手动执行 |
| 暂停 | 停止后续自动调度。已开始的实例继续运行，已入队但尚未开始的自动实例取消 |
| 恢复 | 从恢复时刻重新计算下一次计划，暂停期间的时刻默认跳过 |
| 删除 | 软删除定义，拒绝未来触发，保留执行与投递历史 |
| 超时 | 总执行上限建议 10 分钟，随现有对话 Worker 和工具预算一起校验 |
| 修订控制 | 每次编辑生成 revision，运行实例固定采用已接受的执行配置 |

自动触发依据数据库 clock_timestamp，而非 Worker 主机时间。管理员可配置每账号任务数、最短间隔及全局并发。例如首版可采用 20 个启用任务、每账号 2 个并行定时执行、全局低并发起步。具体阈值应在真实模型限额和负载测试后确定。

## 5. 数据模型

所有主键使用现有 UUID 约定，时间使用 timestamptz，业务状态采用显式 CHECK 或应用约束。任务和运行通过账号、外键与事务检查保证归属一致。

### 5.1 scheduled_tasks

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| id / account_id | uuid / text | 任务身份、所有者 |
| name / instruction | text | 名称、用户原始任务说明 |
| schedule_spec | jsonb | 经过校验的 once、cron 或 interval 配置 |
| time_zone | text | IANA 时区 |
| state | text | active、paused、completed、failed、deleted |
| model_id | text | 用户选择的逻辑模型路由 |
| thinking_mode / thinking_effort | text | 回答模型参数 |
| destination_conversation_id | uuid | 用户选择的交付对话 |
| execution_conversation_id | uuid | 任务专属执行对话 |
| next_run_at / last_scheduled_at | timestamptz | 下次和上次自动发生的计划时刻 |
| overlap_policy / catchup_window_seconds | text / integer | 重叠与错过计划的处理策略 |
| revision | bigint | 配置版本与乐观并发控制 |
| created_at / updated_at / deleted_at | timestamptz | 生命周期时间 |

部分索引 `(next_run_at, id) WHERE state='active' AND next_run_at IS NOT NULL` 支撑到期扫描。

### 5.2 scheduled_task_runs

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| id / task_id / account_id | uuid / uuid / text | 实例身份与归属 |
| trigger_type | text | scheduled、manual、retry |
| scheduled_at / requested_at | timestamptz | 计划时刻与触发请求时间 |
| idempotency_key | text | 触发幂等身份 |
| task_revision / execution_snapshot | bigint / jsonb | 本次冻结的任务指令、模型选择、时区等配置 |
| status | text | queued、dispatching、ready、running、succeeded、failed、skipped、cancelled |
| turn_id | uuid | 实际对话轮次，创建后保持唯一 |
| attempt_count / lease_expires_at | integer / timestamptz | 运行派发尝试次数和租约 |
| start_deadline_at | timestamptz | 最晚允许开始的时刻，自动运行按照计划及补跑窗口计算 |
| lease_owner / lease_generation | text / bigint | 并发领取及过期写回保护 |
| started_at / finished_at | timestamptz | 执行起止时间 |
| error_code / error_message | text | 可公开的错误 |
| retry_of_run_id | uuid | 用户主动重跑关联 |
| request_id | text | 日志查询和模型用量关联身份 |

自动执行约束使用 `UNIQUE(task_id, scheduled_at) WHERE trigger_type='scheduled'` 对应的部分唯一索引。手动和重跑使用任务内唯一 idempotency_key。另设一个部分唯一索引约束同一任务的非终态实例，避免重叠。

### 5.3 task_run_deliveries

| 字段 | 含义 |
| --- | --- |
| id / run_id / channel / destination_id | 投递身份、来源和目的地 |
| status | pending、delivering、delivered、failed、suppressed |
| attempt_count / next_attempt_at | 投递重试状态 |
| message_id / delivered_at | 对话结果引用及实际到达时间 |
| last_error_code | 可安全展示的失败原因 |

对话投递唯一键为 `(run_id, channel, destination_id)`。第二阶段邮件在同一表中增加 email channel 及相应传输数据。执行成功与交付成功分别记录，便于仅重试交付。

### 5.4 message_outbox

| 字段 | 含义 |
| --- | --- |
| id | 固定消息 ID |
| message_type / aggregate_id | 消息类型、业务主键 |
| routing_key / payload / schema_version | 路由、精简消息体和契约版本 |
| available_at | 最早发布时间 |
| attempts / claimed_until / claimed_by / publish_generation | 发布尝试、领取租约与发布代数 |
| published_at / last_error | 成功确认时间或故障信息 |
| created_at | 事务生成时间 |

建立未发布记录的 available_at 部分索引，以业务主键和消息类型作为阶段唯一键。同一轮次、运行或投递的每个阶段复用一条 Outbox 记录。已发布记录在对应业务步骤仍可恢复时保留，业务进入终态后按保留策略清理。数据库将任务业务变化及相应 Outbox 行在同一事务提交。

### 5.5 对话与历史映射

给 conversations 增加执行专用类型及 task ID 关联。每个定时任务拥有一条专属执行对话，默认从用户普通对话列表中过滤，可通过任务运行记录进入。既有普通对话结构、消息和网页快照继续作为执行证据。

目标会话增加 scheduled result 类型的时间线条目，通过 run ID 指向任务执行结果，并共享现有消息顺序分配机制。建议实现 `conversation_task_results` 表，取现有全局消息 position 序列为其分配排序值，统一分页查询和 SSE 更新。结果正文与引用权限根据来源 turn 和任务所有者校验。目标对话后续追问可按需加载该条结果或其网页证据，并受上下文预算限制。

## 6. RabbitMQ 拓扑与契约

### 6.1 Exchange 和 Queue

采用 AMQP 0-9-1，Go 使用 RabbitMQ 维护的 `github.com/rabbitmq/amqp091-go` 客户端。使用 durable direct exchange、持久化消息、明确绑定和各用途独立队列。

| Exchange / Routing key | Queue | Consumer |
| --- | --- | --- |
| personal-agent.work / schedule.run | personal-agent.schedule.run | Scheduled Run Dispatcher |
| personal-agent.work / conversation.interactive | personal-agent.conversation.interactive | 交互式 Conversation Worker |
| personal-agent.work / conversation.scheduled | personal-agent.conversation.scheduled | 定时 Conversation Worker |
| personal-agent.work / result.conversation | personal-agent.result.conversation | Result Delivery Worker |
| personal-agent.work / result.email（第二阶段） | personal-agent.result.email | 邮件投递进程 |
| personal-agent.dead / 对应失败 routing key | 对应 dead-letter queue | 管理端排查与人工恢复 |

交互和定时使用独立队列与消费者并发配额，防止大量定时任务占满用户正在等候的回答资源。发布时使用 mandatory 标记并处理 Basic.Return，publisher confirms 与返回结果按消息相关身份关联，处理成功后才写 published_at。队列声明、绑定、DLX、TTL、最大长度和消费者参数放在部署定义及版本控制文件中。

首版在现有单主机 Compose 部署一个 RabbitMQ 节点，使用持久化磁盘卷及 quorum queues。单节点只能提供持久化和恢复能力。跨故障域的三个 RabbitMQ 节点及多数派可用性是后续高可用部署方向。对 quorum queue 的 DLX 配置需明确选择消息安全策略，若启用 at-least-once dead-lettering，应同时满足该版本所需 overflow 等配置。

### 6.2 消息格式

RabbitMQ 消息只携带业务身份、关联信息及契约版本。任务说明、网页正文、用户对话内容和供应商凭据继续由相应业务模块根据运行 ID 从 PostgreSQL 或现有 Runtime 获取。

```json
{
  "schemaVersion": 1,
  "messageId": "uuid",
  "type": "schedule.run",
  "aggregateId": "run-uuid",
  "requestId": "request-uuid",
  "occurredAt": "2026-12-06T00:00:00Z"
}
```

AMQP BasicProperties 使用 message_id、correlation_id、content_type=application/json、delivery_mode=2。消息默认不设置短期 TTL，调度窗口和业务超时由数据库判定。消费者支持当前契约，遇到不支持的 schema 或无法解析的 payload 记录原因并进入 DLQ。

### 6.3 ACK、重试与租约

RabbitMQ 以至少一次投递设计。Publication confirm 证明 broker 接收消息，消费 ACK 对应消费者处理后的确认；两者互相独立。由于网络断开或进程崩溃均可能造成重复消费，状态事务和幂等约束是基础。

- Publisher 以短事务领取 Outbox，递增 publish_generation，完成发送并等待 confirm。随后用 `id + publish_generation + claimed_by` 条件更新发布状态。确认未知时使用相同 message ID 再发布，mandatory return 视为发布失败。过期领取产生的迟到 confirm 或失败回调均由同一条件挡住。
- 消费者使用手动 ACK，消费时先按业务 ID 读取数据库状态，通过事务完成领取与状态迁移。终态或已经完成关联的重复消息直接确认。
- Conversation Worker 的执行可能跨多分钟。领取轮次租约成功后 ACK，由数据库通过租约、generation 和独立恢复扫描负责尚未结束的已领取任务。租约必须覆盖既有最长执行预算并定期更新，完成写入需校验领取代数。
- 基础设施短期错误（数据库不可用、网络异常）按指数退避重新连接。需要延迟重试的业务消息在事务中重置对应 Outbox，设置 available_at，提交后 ACK 原消息。避免无限即时 requeue。
- 轮次生成开始后遇到 Worker 崩溃，承认模型供应商侧可能已计费且结果未提交。首版沿用可观测失败的恢复语义，标记中断并允许显式重跑，避免自动重复执行整个有成本的调用。
- 无效契约、超过基础设施重试次数的消息可进入 DLQ。管理端查看消息身份与错误，人工重投递仍验证业务状态。DLQ 记录失败线索和运维恢复所需信息，真实失败状态由数据库登记。
- 推荐初始 prefetch 为每消费者实际并发量或 1，Publisher confirm 5 秒超时，退避 1、5、30、120 秒并设次数上限。对于持续故障的 Outbox 保留待处理记录并报警，不删除未派发业务。

### 6.4 连接与部署

RabbitMQ 使用应用独立 vhost，例如 `/personal-agent`，发布和消费账户按 queue/exchange 操作授权。配置 AMQP TLS（跨主机）及凭据注入；生产单主机容器内以私有 broker 网络连接。AMQP 与管理面板仅供对应内部进程和受控运维网络使用。

部署配置固定 RabbitMQ 镜像版本，配置数据卷、健康检查、磁盘和内存告警，测试节点重启恢复。客户端分别维护消费和发布连接，监听 NotifyClose、NotifyReturn 和 NotifyPublish，按退避重建连接、channel、绑定与消费订阅。API 启动和普通查询只依赖其业务数据库，RabbitMQ 暂时不可用时仍能接受并保存请求，状态显示等待派发。

## 7. 核心执行流程

### 7.1 自动调度

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant DB as PostgreSQL
    participant P as Outbox Publisher
    participant Q as RabbitMQ
    participant D as Run Dispatcher
    participant W as Conversation Worker
    participant R as Agent Runtime
    participant V as Delivery Worker
    S->>DB: 锁定到期任务
    S->>DB: 原子写入 run、outbox、next_run_at
    P->>DB: 领取 outbox
    P->>Q: publish schedule.run
    Q-->>P: confirm
    P->>DB: 标记已发布
    Q->>D: 消费 run ID
    D->>DB: 校验并领取运行、创建 turn 与 outbox
    D-->>Q: ACK
    P->>Q: publish conversation.scheduled
    Q->>W: 消费 turn ID
    W->>DB: 领取轮次与建立租约
    W-->>Q: ACK
    W->>R: Intent、工具、回答
    R-->>W: 流式正文与用量
    W->>DB: 原子完成 turn、run、delivery 与 outbox
    P->>Q: publish result.conversation
    Q->>V: 消费 run ID
    V->>DB: 幂等写结果条目、交付状态和账号事件
    V-->>Q: ACK
```

Scheduler 每秒批量领取到期任务。使用 `FOR UPDATE SKIP LOCKED` 并限制单批数量（例如 100 条），在事务中检查任务 revision、状态、重叠策略，创建 run，计算下一次绝对时间，写 Outbox 和更新 next_run_at。调用模型配置或外部服务等慢操作由 Dispatcher 在领取之后进行。

Dispatcher 读取运行快照并校验账号、任务、执行对话和模型路由当前是否仍可用。prepareTurn 的 Runtime 查询在数据库长事务之外进行。把执行配置的已发布版本和提示词版本在派发时固定。锁定 run 及执行对话后复用 queueTurn，并使用 `task-run:<run_id>` 作为轮次幂等键，在同一个事务绑定 run.turn_id、写入 conversation.scheduled Outbox 与迁移 run 状态。若消息再送，到达已绑定轮次的 run 时返回原 turn ID。

Dispatcher 提交轮次后将运行置为 ready，Conversation Worker 成功领取轮次才转为 running。两个入口均检查 start_deadline_at；尚未真正开始的过期自动运行标记 skipped，并同步结束其已创建的 queued 轮次。异步暂停、取消和账号状态改变通过相同的领取事务生效。手动触发保留独立的等待上限，并在重试时继续使用原运行身份。

终态提交建议由现有 finishLocked 调用统一运行完成逻辑，在同一事务内更新轮次、运行状态、投递记录并创建投递 Outbox。已成功的回答产物与执行证据可独立于目标对话保存。交付事务同时写入结果条目、投递状态和账号事件，重投时返回已有结果条目。

### 7.2 普通用户对话

用户 POST 对话消息的入口保持 202 异步提交。轮次和 Outbox 同时提交后，Publisher 把 turn ID 派发到 conversation.interactive 队列。Worker 按 ID 领取且继续遵守现有同会话单活动轮次约束。用户 SSE 继续从 PostgreSQL conversation_account_events 读取持久化事件并支持断线续接。

```mermaid
flowchart LR
    U["用户发送消息"] --> A["Go API"]
    A --> D["轮次 + Outbox 事务"]
    D --> P["Publisher"]
    P --> MQ["交互队列"]
    MQ --> W["Conversation Worker"]
    W --> E["持久化流式事件"]
    E --> B["SSE / 跨端同步"]
```

### 7.3 自然语言创建任务

Intent 输出结构化计划草稿，包括一次性时间或周期、时区、用户说明和交付对话。后端使用真实账号、当前对话及当前时钟完成校验，模型输出中的任务 ID、用户 ID 和时区必须由服务端核对。

用户看到任务卡片和下次执行时间，确认后提交统一创建接口。对明确表达地点和时间的任务可直接利用已解析的配置填表，时间含义有歧义时要求澄清。例如“每周五晚上”需要具体时间，“下周一”基于用户时区计算。任务创建、修改、暂停、删除、立即运行均通过相同任务管理接口，具有确定的状态和幂等身份。

## 8. 失败处理及状态管理

### 8.1 状态图

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> dispatching
    dispatching --> ready
    ready --> running
    dispatching --> failed
    dispatching --> queued: 延迟重试
    queued --> cancelled
    dispatching --> cancelled
    ready --> cancelled
    queued --> skipped
    dispatching --> skipped
    ready --> skipped
    running --> succeeded
    running --> failed
    running --> cancelled
    [*] --> skipped: 重叠或错过
    succeeded --> [*]
    failed --> [*]
    cancelled --> [*]
    skipped --> [*]
```

任务计划状态与运行实例状态独立。一次性自动计划被接受后清空 next_run_at，执行终止时依据结果更新任务状态。同一运行的交付状态在 task_run_deliveries 单独维护。

### 8.2 故障矩阵

| 故障时刻 | 恢复措施 |
| --- | --- |
| 数据库已提交，RabbitMQ 连接断开 | Outbox 待发布行保留，重连后继续 |
| broker 已接受消息，发布进程确认前崩溃 | 原 message ID 重发，消费幂等 |
| RabbitMQ 重投相同 run ID | 查找原运行及已绑定轮次，拒绝重复创建 |
| 消费者领取后崩溃 | 租约扫描恢复；已开始模型执行的轮次标记中断并保留部分结果 |
| 轮次结束后 Delivery Worker 崩溃 | 终态事务已保存投递任务，重新消费时只写尚未提交的结果 |
| 目标对话被归档或删除 | 存入历史，投递明确为失败或暂停，用户可选择恢复或更换目标 |
| 任务所有者停用 | 拒绝新执行，排队任务标记停止；重新激活后需重新启用任务 |
| 模型下线 | 记录 MODEL_NOT_FOUND，暂停或等待用户更换模型，明确失败次数 |
| 服务长时间停机 | Scheduler 根据 catchup window 补最近有效自动时刻，记录其余遗漏 |
| 取消与派发并发 | 先锁任务及 run，状态迁移以 revision、lease generation 为条件 |
| RabbitMQ 队列清空或丢失 | 恢复扫描检查未完成业务阶段及 Outbox，补发丢失的唤醒消息 |

恢复扫描周期性处理长时间停留的 queued/dispatching/ready、过期运行租约、到期投递及 Outbox。对于已确认发布但业务阶段仍待领取的记录，扫描在同一事务中先锁定并复核业务状态，再锁定该阶段现有 Outbox 行。已超过重发等待时间且无有效发布租约时，原子清空 `published_at`、设置 `available_at`、清除领取字段并递增 `publish_generation`。该行随后重新进入 Publisher 的扫描范围，沿用原 message ID。业务重试使用同一重置操作，可以使仍在进行的旧发布失效。首次发布、恢复补投和业务重试共用阶段唯一键，重发按退避间隔限速。验收时保留原已发布记录，清空隔离 broker 队列，再验证原业务记录能完成且只有一次业务提交。

## 9. 用户端与管理端

用户端新增「定时任务」入口。页面提供任务列表、创建编辑表单和单任务详情。列表按状态、执行周期、近期执行结果筛选，包含下一次执行时间及可执行操作。

任务详情页含配置卡片、未来运行时间预览和分页运行历史。每条运行显示触发方式、计划时间、实际开始、耗时、执行状态、投递状态、模型及用量摘要，并提供「查看结果」「查看执行轨迹」「重试投递」等状态适配操作。仍处于执行中的任务提供取消单次运行。

指定对话内新增任务创建卡片和报告卡片。报告卡片展示任务名称、执行时间、内容预览、查看全文和引用，支持同会话继续追问。复用现有 UI 设计系统和无障碍交互，手机窄屏下保持可操作。

管理端扩展运行监控视图，按用户、任务、状态、触发方式和时间筛选。队列详情聚合待消费消息、活跃消费者、失败和等待最久记录。现有管理后台的选择流程复用 Modal.vue，运行历史和模型缓存统计通过 turn ID 关联。

## 10. HTTP 接口清单

| 方法与路径 | 用途 |
| --- | --- |
| GET /v1/scheduled-tasks | 当前账号任务列表，游标分页 |
| POST /v1/scheduled-tasks | 创建，使用 Idempotency-Key |
| POST /v1/scheduled-tasks/preview | 校验结构化时间表达式并预览 |
| GET /v1/scheduled-tasks/{id} | 详情 |
| PATCH /v1/scheduled-tasks/{id} | 编辑，expectedRevision 防止覆盖并发修改 |
| POST /v1/scheduled-tasks/{id}/pause | 暂停 |
| POST /v1/scheduled-tasks/{id}/resume | 恢复 |
| POST /v1/scheduled-tasks/{id}/runs | 手动触发，返回 202 和 run ID |
| DELETE /v1/scheduled-tasks/{id} | 软删除 |
| GET /v1/scheduled-tasks/{id}/runs | 分页运行历史 |
| GET /v1/scheduled-tasks/{id}/runs/{runId} | 单次运行结果及关联轨迹 |
| POST /v1/scheduled-tasks/{id}/runs/{runId}/cancel | 取消未终止运行 |
| POST /v1/scheduled-tasks/{id}/runs/{runId}/retry | 用户显式创建重跑实例 |
| POST /v1/scheduled-tasks/{id}/runs/{runId}/redeliver | 重试已有结果投递 |

创建示例

```json
{
  "name": "AI 每日简报",
  "instruction": "搜索最近24小时的人工智能进展，归纳重要新闻并提供引用。",
  "schedule": {
    "type": "cron",
    "expression": "0 8 * * *",
    "timeZone": "Asia/Shanghai"
  },
  "modelId": "lucoo/deepseek-v4.1-flash",
  "destinationConversationId": "conversation-uuid"
}
```

所有用户接口从既有 HttpOnly Cookie + Redis 会话取得真实 account ID，调用现有账号和会话归属检查。新增账号事件建议使用 scheduled_task.updated、scheduled_task_run.updated 和 conversation.task_result_added，并扩展现有 SSE 解析与事件恢复。对运行中的任务应在页面显示「已安排」「等待执行」「执行中」等业务状态。

## 11. 场景说明

### 11.1 每日 AI 新闻简报

用户在正在使用的对话中输入“每天早上 8 点，给我一份过去 24 小时 AI 最新进展的中文简报”。Agent 展示 Asia/Shanghai、每天 08:00、当前交付对话。用户确认后系统保存计划。8 点 Scheduler 建立一期 run，Worker 自动 Search 和 Fetch，产出含来源的报告，并在原对话出现结果卡片。若用户当时离线，稍后打开仍可查看。

### 11.2 一次性任务

用户要求“明天下午 3 点查询苹果公司的股价和近期走势”。在 2026-12-05 创建时，计划是 2026-12-06 15:00 Asia/Shanghai，即 07:00 UTC。执行后任务不再安排下一次自动时刻，历史可查，用户可单独发起重跑。

### 11.3 文档变更监测

用户创建每隔 4 小时检查 DeepSeek 官方模型文档的任务，首版运行固定说明，专属执行会话保存每期网页快照。第二阶段条件通知以稳定的快照版本、内容散列或结构化变化事实判定是否命中触发条件，未发生变化时保留运行历史并抑制报告投递。

### 11.4 立即运行、暂停和时区

日报每天 08:00 自动运行。用户下午 15:30 点击立即运行，生成一条独立运行记录，次日 08:00 的自动计划保持原时刻。点击暂停后未来自动执行取消，仍可手动生成一期。用户创建“纽约每周一 09:00”时，任务在 America/New_York 日历计算，跨夏令时维持当地九点。

### 11.5 服务故障与恢复

原定晨报 08:00，RabbitMQ 在 07:55 断开，Scheduler 08:00 正常落库，Outbox 积压，08:10 RabbitMQ 恢复后发布并完成报告。管理页显示 scheduledAt=08:00、startedAt=08:10 以及等待时间。若停机超过补跑窗口，过期实例记录为 skipped，次日计划正常。

## 12. 可观测与资源计量

每个运行串联 task_id、run_id、turn_id、request_id、outbox_id 和 AMQP message_id。记录调度延迟、发布延迟、排队时长、模型执行时长、交付时长、投递重试和用量。

建议首版指标覆盖以下项目。

- Scheduler 最后一次成功扫描时间、到期任务数量、错过和跳过次数。
- Outbox 未发布数量、最早待发布时间、confirm 超时与 unroutable 次数。
- RabbitMQ ready / unacked 数量、消费者数量、重投递数量、DLQ 积压。
- 各 Worker 并发、任务成功率、运行时长、过期租约与恢复数量。
- 结果待投递数量、交付成功率、失败原因。
- 每账号及任务的累计模型调用次数、输入输出 Token、缓存命中量、估算费用与上游缺报覆盖。

结构化日志不记录密钥或文档全文，模型用量继续使用现有 model_calls。实验时对人工交互和定时任务分别测量等待时间及缓存命中率，验证两条队列之间的隔离效果。

## 13. 部署、迁移与回滚

### 阶段 A · 消息基础设施

新增 RabbitMQ Compose 服务、私有网络、持久化数据卷、配置与 Go AMQP 客户端。建立 exchange、queue、DLQ、Publisher 和数据库 Outbox。实现消息契约兼容、重连、发布确认及恢复测试。

### 阶段 B · 迁移现有对话队列

增加轮次按 ID 领取入口、派发模式和 Outbox。此阶段同时交付独立的交互轮次恢复扫描，负责补发长时间未被领取的 queued 轮次，以及将租约过期的 generating 轮次收为中断并释放同会话唯一活动轮次约束。这个扫描和消费者一起在切换前验收。故障注入必须覆盖领取并 ACK 后杀死 Worker，以及已确认发布的 broker 消息丢失。前者要在租约到期后允许该会话继续发消息，后者要补投原轮次且只生成一次回答。

先在测试环境以 PostgreSQL 领取为主，验证 RabbitMQ Publisher 和回放消费者。正式切换时暂停旧 Worker 领取，等待活动生成结束，对仍为 queued 的轮次在事务内补写唯一 Outbox，再启用 RabbitMQ 消费型 Worker。两种模式共用数据库状态约束，生产只启用一个领取入口。

### 阶段 C · 定时任务

应用新增表迁移并接入 Scheduler、Run Dispatcher、任务专属执行对话、任务 API 及前端管理页。先启用一次性与日历任务，补齐固定间隔与时区边界测试。

### 阶段 D · 交付及生产验收

上线目标对话结果、运行历史、权限、SSE、投递恢复扫描、限流及运行监控。验证同账号跨设备、模型失败、输入预算、连续追问和生产网关路由。后续接入第二阶段邮件通知。

### 实施拆分与配置

建议将改造通过 4 个依赖有序的 PR 提交，便于逐步回归及部署。

| PR | 主要代码位置（新增路径为建议） | 独立验收条件 |
| --- | --- | --- |
| 1 消息基础设施 | backend-go/internal/messaging、backend-go/migrations、deploy/docker | 发布确认、重复消费、broker 重连、未发 Outbox 恢复 |
| 2 对话派发迁移 | conversations.go、conversation_worker.go、backend-go/cmd/conversation-worker | 原对话端到端通过，待执行轮次完整迁移，ACK 后崩溃和 broker 丢消息可恢复 |
| 3 调度与运行 | backend-go/internal/backend 内定时任务模块、backend-go/cmd/scheduler、backend-go/migrations | 所有时间类型、任务管理及完整状态机通过 |
| 4 交付与 UI | 后端结果交付模块、frontend/user、frontend/admin-vue | 多端结果恢复及历史、引用权限、故障和运行监控通过 |

环境变量和开关建议包括 RABBITMQ_URL、RABBITMQ_PREFETCH、OUTBOX_PUBLISH_CONCURRENCY、SCHEDULER_POLL_INTERVAL、SCHEDULED_WORKER_CONCURRENCY、INTERACTIVE_WORKER_CONCURRENCY、CONVERSATION_DISPATCH_MODE（postgres 或 rabbitmq）。最终默认值由部署配置提供。RabbitMQ 密钥使用部署环境凭据管理，开发环境使用独立 vhost 和测试账户。前端可先用功能标志隐藏未就绪的定时任务入口，等待调度、执行、交付三个模块都通过健康检查后启用。

### 第二阶段邮件交付

运行成功后依据任务的交付配置创建 conversation 和 email 两类投递记录，分别进入各自队列。邮件目的地优先选择当前账号已验证邮箱，使用现有 SMTP 配置与发送逻辑。邮件正文默认提供简报摘要及应用内查看结果链接。邮件模板与完整报告均关联原 run ID。SMTP 发送确认与邮件到达存在独立状态，若连接在发送后中断，可能出现确认不明的情况。此时记录未知状态并按有限策略重试，避免重复生成报告及无休止发送。

在阶段 B 增加 `conversation_turns.dispatch_kind`，既有及普通轮次默认 `interactive`，定时轮次在创建事务写入 `scheduled`。RabbitMQ 消费者按 ID 和对应类型领取。阶段 C 启用定时任务前，先部署并验证兼容版 PostgreSQL Worker。其领取和过期租约扫描均限定 `interactive`。保留该镜像作为定时任务上线后的回滚版本。

回滚时关闭定时任务写入口和调度器，停止新的 RabbitMQ 领取。等待已领取任务结束或按租约恢复规则记录中断，再将交互式对话切回兼容版 PostgreSQL Worker。定时任务的轮次、运行记录、投递记录和 Outbox 保留，由定时任务恢复流程校验状态、开始期限和权限后处理。上线后的回滚验证需保留一条待执行的定时轮次，覆盖已过期和所有者停用两种情况，确认兼容 Worker 仍可完成交互轮次，待执行定时轮次保持原状态。数据库新增结构、RabbitMQ 卷、备份和兼容镜像随发布保留。

## 14. 评测与上线验收

先由固定夹具实现确定性的调度、失败注入与回放测试，再使用真实 RabbitMQ、PostgreSQL 和模拟模型执行端到端回归。真实供应商调用独立按需运行，与现有 Harness 50 条评测的使用习惯一致。

| 类别 | 必测 |
| --- | --- |
| 时间 | 过去时间拒绝、一次性、每日每周、月末、跨午夜、间隔、夏令时缺失与重复时刻、时区修改 |
| 任务管理 | 重复创建、编辑修订冲突、暂停恢复、手动运行后计划时刻、删除、取消 |
| 并发 | 双 Scheduler 同时扫描、消费者重复派发、相同会话或任务重叠、两个账号公平性 |
| 消息 | Publisher confirm 丢失、mandatory return、broker 重启、Consumer crash、DLQ、消息版本不支持 |
| 执行 | 模型下线、工具失败、Worker 中断、取消、租约过期、回放引用完整性 |
| 交付 | ACK 前崩溃、重复消息只投递一次、目标删除、失败转历史、跨设备同步 |
| 回归 | 原对话、附件、语音、搜索、OCR、用量和上下文预算、50 条已有 Harness 夹具 |
| 权限 | 其他账号不能查看、编辑、手动运行、读取结果或重投递他人任务 |
| 负载 | 定时任务积压时普通对话仍可排队执行，停机恢复能收敛 |

建议量化验收采用三组独立指标。无积压条件下 95% 的到期任务在 5 秒内创建 run，故障注入验证同一自动时刻始终只有一条运行记录，正常情况下每一期成功的任务在目标对话只出现一份报告。这些阈值是首版建议目标，生产环境可依据实际吞吐和模型响应时间调整。真实供应商验收至少覆盖 3 类任务并检查最终报告、工具轨迹、用量和缓存记录。

## 15. 参考资料

- OpenClaw Automations 的任务管理、独立执行、结果投递和运行历史。[文档](https://docs.openclaw.ai/automation/cron-jobs/managing-jobs.md)
- ChatGPT 使用自然语言创建、管理一次性与周期任务。[文档](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)
- Temporal Schedules 的暂停、重叠策略、补跑窗口和手动触发。[文档](https://docs.temporal.io/schedule)
- Kubernetes CronJob 的时区、幂等和错过计划处理。[文档](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/)
- RabbitMQ 官方源文档的 publisher confirms、consumer acknowledgements 和 prefetch。[源码文档](https://raw.githubusercontent.com/rabbitmq/rabbitmq-website/main/docs/confirms.md)
- RabbitMQ 官方源文档关于至少一次消息投递、网络恢复和幂等消费者。[源码文档](https://raw.githubusercontent.com/rabbitmq/rabbitmq-website/main/docs/reliability.md)
- RabbitMQ quorum queue 的复制、安全和死信交付策略。[源码文档](https://raw.githubusercontent.com/rabbitmq/rabbitmq-website/main/docs/quorum-queues/index.md)
- RabbitMQ DLX 配置。[源码文档](https://raw.githubusercontent.com/rabbitmq/rabbitmq-website/main/docs/dlx.md)
- Go AMQP 客户端。[官方仓库 README](https://raw.githubusercontent.com/rabbitmq/amqp091-go/main/README.md)
- robfig/cron v3 的时区、Schedule.Next 和任务重叠机制。[Go 文档](https://pkg.go.dev/github.com/robfig/cron/v3)
