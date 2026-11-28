# Personal Agent Vue 管理后台

使用 Vue 3、TypeScript、Vite、Vue Router 和 lucide-vue-next。Vite 把同源的 /v1 请求转发到本地后端。

## 本地启动

准备 Node.js 24+、npm 和 PostgreSQL 命令行工具。`pg_config --bindir` 应能定位 `initdb` 和 `pg_ctl`。也可通过 `ADMIN_VUE_PG_BIN` 指定 PostgreSQL 的 `bin` 目录。

从 personal-agent 工作区根目录执行。

~~~sh
npm ci --prefix backend
npm ci --prefix agent-runtime
npm ci --prefix frontend/admin-vue
npm --prefix frontend/admin-vue run local
~~~

打开 [Vue 管理后台](http://127.0.0.1:5280)，点击「通过身份服务登录」，选择 `owner@example.test`。本地脚本会启动独立 PostgreSQL、执行迁移、初始化所有者，并启动仓库现有的后端、本地身份服务、邀请 worker、Runtime 和模型替身。用 Ctrl+C 停止服务。开发数据保存在 `frontend/admin-vue/.local/`。

| 服务 | 默认端口 | 覆盖变量 |
| --- | --- | --- |
| Vue | 5280 | `ADMIN_VUE_VUE_PORT` |
| 后端 | 3300 | `ADMIN_VUE_BACKEND_PORT` |
| Runtime | 3301 | `ADMIN_VUE_RUNTIME_PORT` |
| 本地身份服务 | 4301 | `ADMIN_VUE_IDENTITY_PORT` |
| 模型替身 | 4310 | `ADMIN_VUE_MOCK_PORT` |
| PostgreSQL | 55436 | `ADMIN_VUE_PG_PORT` |

如需改端口，在同一启动命令前设置环境变量。例如 `ADMIN_VUE_VUE_PORT=5290 npm --prefix frontend/admin-vue run local` 会同步注册 `http://127.0.0.1:5290/auth/callback`。使用 `127.0.0.1` 打开页面，使访问地址和注册的回调地址一致。默认管理客户端为 `personal-agent-admin-web`，管理 API audience 为 `personal-agent-admin-api`。

首次选择 `operator@example.test` 时，后端会建档并拒绝普通用户进入后台。随后以所有者登录，在账号详情中将该账号设为「运营管理员」，再用其登录即可查看运营权限。默认模型替身支持草稿连接测试。

## 接入已启动的服务

在 `frontend/admin-vue` 执行 `cp .env.example .env.local`，按实际服务地址调整 `ADMIN_BACKEND_URL`、`ADMIN_VUE_PORT` 和 `VITE_OIDC_*`，然后运行 `npm run dev`。在身份服务注册该页面源下的 `/auth/callback` 与退出回跳地址，并为后台客户端配置管理 API audience。使用资源标识参数的提供方可设置 `VITE_OIDC_AUDIENCE_PARAMETER=resource`。

## 类型检查与构建

~~~sh
npm --prefix frontend/admin-vue run typecheck
npm --prefix frontend/admin-vue run build
~~~

部署时在构建环境提供实际 `VITE_OIDC_*`，同源托管 `dist/` 与 `/v1` API，并将前端页面路由（含 `/auth/callback`）回退到 `index.html`。生产身份服务应按管理后台设计为管理客户端启用 MFA。
