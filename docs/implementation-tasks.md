# Personal Agent 实施分工

通用启动指令

> 读取 `docs/implementation-tasks.md`，按当前对话标题直接实现对应模块，自行配置本地开发环境并验证。

接口契约见 [LLM 与鉴权设计](llm-auth-api-design.md) 和 [管理后台设计](admin-console-design.md)。六个对话都使用 GPT-6.2 Sol High，在同一个本地项目目录并行。

只改本模块负责的文件。认证模块拥有后端项目配置和共享应用入口，账号模块拥有管理界面项目配置和共享界面入口，LLM 模块拥有 `agent-runtime` 项目配置和共享 Runtime 入口。各后端功能在 `backend/src/features/<module>/index.ts` 暴露入口。管理页面分别在 `frontend/admin/src/features/{accounts,models,announcements}`，由管理界面公共骨架挂载。后端和管理界面的共享契约以各自正在形成的 README 为准。

自行安装模块需要的本地依赖，在本地验证相关行为。缺少生产身份、密钥管理或模型供应商时，使用本地身份替身、开发密钥适配器或模拟模型供应商。上线凭证通过环境变量和密钥引用管理。完成时报告启动步骤、验证结果和需要外部凭证才能验证的部分。

## 个人助手 · 鉴权与后端基础

实现 OIDC/JWKS 用户和管理员令牌校验、鉴权中间件、GET /v1/me、请求 ID 和错误响应、账号状态拦截，以及独立管理 audience 和后台客户端标识检查。拥有 backend 的项目配置、核心应用组装、数据库连接及 migration runner、账号基础表及首次登录建档、首个 owner 初始化。用 Node LTS、TypeScript、Hono、jose、PostgreSQL，实现本地可复现的基础环境。请优先建立 backend/README.md、可运行的包配置和公共契约，给并行功能模块尽早提供入口。公开用户和管理分组及中间件构造方式。为 llm、conversations、admin-accounts、admin-models、announcements 约定各自 index.ts 导出并接到应用或预留最小注册入口，已有文件直接保留。核心只拥有初始化账号与身份检查，邀请、管理员变更和审计交给账号模块。用本地 JWKS/测试令牌验证身份流程和权限隔离。

## 个人助手 · LLM Runtime 与模型选择

实现 agent-runtime 和首期用户模型接口。负责 agent-runtime 的骨架、YAML/环境变量配置、OpenAI 兼容多供应商适配、稳定 modelId、目录、SSE 及取消、标准错误和私网鉴权。并在 backend/src/features/llm 实现 GET /v1/models、POST /v1/chat/stream 的鉴权后转发，沿用认证线程的公共入口。首期按 YAML 跑通。为 admin-models 留出可注入的指定版本配置解析、私网连接性测试及发布后的版本化调用扩展点。版本化模型模块会在 agent-runtime/src/features/model-config 下实现其专用逻辑，Runtime 骨架由本聊天负责。用两套本地假供应商跑通模型路由和事件序列，避免产生外部模型费用。

## 个人助手 · 管理后台账号与审计

实现账号与审计模块及管理界面公共骨架。负责 backend/src/features/admin-accounts，落实 /v1/admin/me、账号列表和详情、邀请、停用和恢复、角色变更、最后一位所有者保护、审计写入与查询。使用认证线程管理的基础 accounts 表，在本模块新增邀请和审计迁移。为模型配置和公告模块提供可在调用方事务内写审计的公共接口，先记录在模块 README。拥有 frontend/admin 项目级配置、登录与导航骨架、操作日志和 frontend/admin/src/features/accounts。给 models、announcements 预留独立页面入口，建立 frontend/admin/README.md，尽早公布页面注册、鉴权和 API 客户端约定。真实邀请服务通过接口接入，测试覆盖本地替身。

## 个人助手 · 管理后台模型配置

实现管理后台模型配置前后端。负责 backend/src/features/admin-models、frontend/admin/src/features/models、agent-runtime/src/features/model-config 的版本化扩展。实现 YAML 初始导入、草稿修订号、供应商和模型维护、自定义 baseUrl、写入 API Key 且不回显、模型测试、发布、回滚、私网配置读取。外部密钥存储使用接口，提供本地可验证方式并与生产配置区分。采用 LLM 模块的 Runtime 结构和出站策略，写入账号模块提供的审计。发布后新请求读取新版本，既有流和已排队的对话保留接受时的版本。尽量将改动留在所属目录，通过 LLM 与管理控制台预留的入口接入。

## 个人助手 · 站内公告

实现站内公告。负责 backend/src/features/announcements、frontend/admin/src/features/announcements，以及可由普通用户界面复用的公告视图或客户端模块。实现公告的草稿、预览、立即/定时发布、撤回、到期、用户列表和按账号保存的幂等已读。列出当前生效公告，以 UTC 时间传输。复用账号线程的管理端骨架、权限和审计约定。用可控制时钟和本地 PostgreSQL 验证定时可见性及跨设备已读。

## 个人助手 · 云端对话与多设备同步

实现云端对话与两台设备的账号级实时同步。负责 backend/src/features/conversations 及其数据库迁移、生成 worker、测试和演示脚本。落实会话列表和详情快照、turn 提交幂等与并发控制、持久化生成状态和正文、按账号授权和有序提交的 SSE、断线续传。调用 LLM 线程的私网流接口，支持在接收任务时保存管理模型模块提供的 configVersionId。验证 A 发起、B 实时收到同一次生成、A 断开生成继续、B 重连补齐、跨账号拒绝。优先用本地 PostgreSQL 与模拟 Runtime 跑通。

