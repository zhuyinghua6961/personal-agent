# Personal Agent 本地联调

目标主机的 Docker Compose 和 Nginx 配置见 [部署说明](deploy/docker/README.md)。

在项目根目录运行。需要 Node.js 24+、npm、PostgreSQL 服务端工具（`initdb`、`pg_ctl`），以及 macOS 或 Linux 的普通用户账号。

```sh
npm run local:install
npm run local:start
npm run local:status
```

| 入口 | 地址 |
| --- | --- |
| 管理后台 | [http://127.0.0.1:5184](http://127.0.0.1:5184) |
| 普通用户 | [http://127.0.0.1:5186](http://127.0.0.1:5186) |
| Backend | [http://127.0.0.1:3000/healthz](http://127.0.0.1:3000/healthz) |
| 本地 OIDC | [发现文档](http://127.0.0.1:4001/.well-known/openid-configuration) |
| Runtime 私网接口 | `http://127.0.0.1:3001/internal/v1` |
| PostgreSQL | `postgresql://personal_agent@127.0.0.1:55432/postgres` |

后台点击「通过身份服务登录」并选择「所有者」。用户端选择「普通账号」。两个入口使用同一 OIDC issuer，分别注册回调地址、客户端 ID 和 API audience。用两个独立浏览器会话登录同一普通账号，可以看到共享的对话列表和实时回复。

端口及 PostgreSQL 路径可在 [环境变量示例](deploy/local/.env.example) 查看。需要调整时使用 `deploy/local/.env` 或 shell 环境。首次启动会在 `.local-stack/` 创建独立数据库，应用迁移并初始化 `local-owner`。随后依次启动身份服务与模拟供应商、Runtime、Backend、两个 worker、管理端与用户端。就绪检查会确认 OIDC 发现文档、供应商健康接口、Runtime 私网目录、Backend 健康接口、两个 worker 启动和两个 Vite 服务。首次鉴权后的用户目录请求触发 YAML 导入，并通过 Runtime 读回已发布版本。后续启动沿用数据库中的当前版本。

修改以前已导入的供应商地址时，使用后台草稿修改地址并配置该源的密钥，再发布。模拟供应商使用 `local-mock-key`。启动器把模拟供应商的源加入 Runtime 开发白名单。Backend 和 Runtime 共用 `.local-stack/secrets/` 保存并解析版本化的开发密钥引用。启动器每次生成两个不同的服务 token。

| 调用方向 | 配置 |
| --- | --- |
| Backend 与对话 worker → Runtime | `LLM_RUNTIME_URL` 与 `RUNTIME_SERVICE_TOKEN`。目录、即时流、云端对话生成及后台模型测试复用 Runtime 服务认证。 |
| Runtime → Backend | `MODEL_CONFIG_BACKEND_URL` 与 `MODEL_CONFIG_READ_TOKEN`。Runtime 按 `configVersionId` 读取不可变的已发布版本。 |

未绑定版本的新请求读取当前发布版本。即时流建立时选定版本，云端对话接单时将版本写入数据库，worker 按任务记录调用 Runtime。回滚生成一份新版本并切换当前指针。

```sh
# 停止本地服务及其 PostgreSQL，保留本地数据
npm run local:stop

# 查看启动和请求日志
tail -f .local-stack/stack.log
```

本地身份服务只监听回环地址，登录选择器和邀请投递为开发替身。重启会轮换签名密钥，已有页面可退出后重新登录。模拟邀请的接受状态保存在身份服务进程中。

## 验收

启动本地栈后，从根目录运行以下命令。可以在 `deploy/local/.env` 设置 `LOCAL_BROWSER_EXECUTABLE` 使用已安装的 Chrome 或 Chromium。

```sh
npx playwright install chromium  # 已配置本机 Chromium 时可跳过
npm run local:verify
npm run local:smoke
```

`local:verify` 执行 Backend 与 Runtime 的类型检查、构建和现有测试，以及管理端、用户端的构建。测试使用本地 PostgreSQL 的独立 schema。

`local:smoke` 通过实际浏览器完成授权码登录，检查管理端的账号、模型、公告和操作日志，并使用两个独立浏览器会话验证同账号的实时对话。它断开发起设备、暂停另一设备的 SSE，再使用其已应用游标重连。测试会在一轮生成中且另一轮排队时发布配置，核对两轮仍使用旧版本，同时验证新请求、目录和回滚。公告流程经过管理端发布、跨设备确认已读和撤回。测试恢复账号状态、公开模型草稿和生效目录，保留此次验收的版本、邀请、公告、对话和审计记录。请在仍符合示例模型配置的本地栈中串行运行 smoke。

使用真实托管身份服务后需验收管理端 MFA、真实客户端和 audience 配置、JWKS 轮换、会话超时及邀请邮件投递与接受。使用真实模型凭证和生产密钥存储后需验收供应商鉴权、模型能力、真实流式响应与用量，以及部署环境的 TLS 和出站策略。
