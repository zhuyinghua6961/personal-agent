# QQ 聊天与 Markdown 记忆试点

QQ Worker 用官方机器人 WebSocket 接收单聊文本与群 @ 文本，通过现有 LLM Runtime 生成回复。每个单聊和群各自保存会话历史、授权和 Markdown 主题。群里每位发言人独立授权，群主或管理员可以修改群记忆。试点默认使用 PostgreSQL 轮询，也可以通过现有 work publisher 使用 RabbitMQ 派发。

## 启动

在 QQ 开放平台创建测试机器人，选择 WebSocket，配置内邀体验账号并在测试群添加机器人。运行仓库数据库迁移，启动应用的 LLM Runtime，再从 `backend-go` 启动独立进程。

| 环境变量 | 用途 |
| --- | --- |
| `DATABASE_URL` | 应用 PostgreSQL 连接串 |
| `LLM_RUNTIME_URL`、`RUNTIME_SERVICE_TOKEN` | 已运行的 LLM Runtime 内部地址与凭据 |
| `MODEL_CONFIG_READ_TOKEN` | 使用已发布模型配置时，沿用 API 的模型配置读凭据 |
| `QQ_APP_ID`、`QQ_APP_SECRET` | QQ 开放平台凭据 |
| `QQ_INSTANCE_ID` | UUID，固定绑定当前机器人 |
| `QQ_MEMORY_KEY` | 此实例专用的 32 字节随机密钥，经 Base64 编码。与数据库备份分开保存 |
| `QQ_DISPATCH_MODE`、`RABBITMQ_URL` | 可选。使用 `rabbitmq` 时配置连接并运行现有 work publisher。每个机器人实例有独立队列 |
| `QQ_MODEL_ID` | 已获准处理这个试点数据的对话模型 ID |
| `QQ_PRIVACY_NOTICE`、`QQ_PRIVACY_VERSION` | 发给成员的实际试点告知和该告知版本。说明接收范围、7 天短时留存、长期笔记、模型供应商及退出方式 |

```sh
go run ./cmd/db migrate
go run ./cmd/qq-worker
```

官方 GitHub 镜像构建同时提供 `/usr/local/bin/qq-worker`。相同实例仅运行一个 Worker。告知内容更新时使用新版本号。Worker 会清理当前实例的旧会话数据，等待成员重新同意。

## 聊天命令

群聊先 @ 机器人。`/隐私` 获取告知，`/同意 v1` 按实际告知版本授权。授权生效后发送的新文本才进入记忆或触发问答。`/撤销` 停止处理自己的新消息，删除自己确认的主题及版本，并清空本会话短时历史。

- `/记住 上线 / 发版 | 周五 17:00，小周负责` 保存 Markdown 主题。用 `/` 或 `、` 分隔别名。
- `/记忆` 列出主题和条目 ID，`/记忆 发版` 过滤主题，`/记忆 <条目ID>` 查看当前 Markdown。
- `/更新 <条目ID> | 周五改为 18:00` 更新当前版本，保留最近八版。问「发版原来几点」会查历史版本。
- `/忘记 <条目ID>` 删除该条目的版本及本会话短时历史，防止已被引用的条目从助手回复里再次出现。

## 运行与恢复

平台确认发送成功后，该回复才可被后续提问召回。生成后进程退出可以从数据库继续。发送回执缺失时保留未知结果，等发送租约到期后继续处理后续请求。QQ 网关会话在同一进程内断线可尝试恢复，进程重启会建立新会话，平台能否补发取决于网关的会话状态。

数据库快照回滚前，先停用 QQ Worker，按独立删除记录清理恢复数据。无法核对删除记录时，隔离并清除恢复出的该实例数据。设置 `QQ_ACCEPT_AFTER` 为恢复完成后的 RFC3339 时间，使用 `QQ_FENCE_RESTORE=true` 运行一次 Worker，使旧快照中的待处理任务失效并持久化接收时间下限。撤掉 `QQ_FENCE_RESTORE` 后正常启动。终止试点时停止 Worker，按留存约定清除活跃数据与缓存并销毁实例密钥。生产准入还需要验证外部删除记录、备份和供应商的完整清理流程。

联调顺序和后续渠道见 [实现方案](im-markdown-memory-plan.md)。
