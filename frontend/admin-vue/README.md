# Personal Agent Vue 管理后台

使用 Vue 3、TypeScript、Vite、Vue Router 和 lucide-vue-next。Vite 把同源的 /v1 请求转发到本地后端。

## 本地启动

准备 Node.js 24+、Go 1.24.3+、npm 和 PostgreSQL 14+。`pg_config --bindir` 应能定位 `initdb` 和 `pg_ctl`。也可通过 `LOCAL_PG_BIN` 指定 PostgreSQL 的 `bin` 目录。

从 personal-agent 工作区根目录执行。

~~~sh
sh backend-go/scripts/install-local.sh
npm --prefix frontend/admin-vue run local
~~~

打开 [统一登录](http://127.0.0.1:16481) 或 [Vue 管理后台](http://127.0.0.1:16480)。本地用户为 `owner@example.test`、`operator@example.test` 和 `user@example.test`，共用开发密码 `LocalAgent-2026!`，可用 `LOCAL_LOGIN_PASSWORD` 覆盖。验证码为身份服务生成的四位数字。端口、日志和停止方式见 [Go 后端说明](../../backend-go/README.md)。

在「模型配置 → 草稿」可以添加供应商、获取模型、搜索和勾选。模拟供应商的 Base URL 为 `http://127.0.0.1:15310/a/v1`，测试 API Key 为 `local-mock-key`。保存草稿后可发布，发布历史提供回滚操作。

## 接入已启动的服务

按实际服务地址设置 `ADMIN_BACKEND_URL`、`ADMIN_VUE_PORT` 和 `VITE_OIDC_*`。用户端构建设置 `VITE_UNIFIED_ADMIN_ORIGIN`，管理端构建设置 `VITE_UNIFIED_USER_ORIGIN`。为两个 OIDC 客户端各自注册 `/auth/callback`、`/?signedOut=1` 和各自的 API audience。管理端的第二次授权使用 `prompt=none`，身份服务须允许同一 SSO 会话满足管理客户端的访问策略。使用资源标识参数的提供方可设置 `VITE_OIDC_AUDIENCE_PARAMETER=resource`。

## 类型检查与构建

~~~sh
npm --prefix frontend/admin-vue run typecheck
npm --prefix frontend/admin-vue run build
~~~

部署时使用预先配置的 HTTPS origin，两端的 `/v1` 均路由至 Go 后端。页面路由回退到各自的 `index.html`，包含管理端的 `/auth/continue` 和两端的 `/auth/callback`。托管身份服务负责用户名、密码、验证码页面、MFA 和会话退出，按部署环境配置这些能力。
