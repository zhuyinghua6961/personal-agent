# Personal Agent

Personal Agent 是一个可自部署的个人助手。你可以在同一个工作区和不同的 AI 模型对话，用它梳理问题、起草内容和推进日常任务。对话保存在服务端，换一台设备登录同一个账号，就能继续之前的对话。

## 目前能做什么

- **和不同模型对话**。每轮可以选择已发布的模型，回复实时显示。
- **在多台设备上继续对话**。同一账号可以同时在多台设备登录，并同步对话及回复进度。
- **管理自己的部署**。在管理后台接入多家模型供应商，选择用户可见的模型，并管理账号、站内公告和发件邮箱。

## 项目排期

正在开发的功能、待办和后续发布日期统一记录在 [项目排期](docs/roadmap.md)。

## 开发与部署

用户端使用 React，管理端使用 Vue。Go 后端负责账号、会话和业务数据，TypeScript Agent Runtime 负责调用模型供应商。PostgreSQL 保存业务数据，Redis 管理登录会话。

在仓库根目录启动本地开发环境。

```sh
npm run local:install
npm run local:start
npm run local:status
```

启动后可以打开 [本地用户端](https://127.0.0.1:16481/) 或 [本地管理端](https://127.0.0.1:16481/admin/)。使用 `npm run local:stop` 停止服务。

开发环境要求、测试账号与回归步骤见 [Go 后端说明](backend-go/README.md)。自部署配置见 [Docker 与 Nginx 部署说明](deploy/docker/README.md)。

### PR 检查

提交到 `dev` 的 PR 按改动路径运行检查。GitHub 的必需检查 `Application regression` 汇总本次选中的任务。

| 改动范围 | 检查 |
| --- | --- |
| 说明性文档及配图 | 判定改动范围后直接通过 |
| Go 后端、Agent Runtime、TypeScript 后端 | 应用构建和跨服务回归 |
| 用户端、Vue 管理端及共享前端代码 | 前端构建、浏览器回归和生产网关检查 |
| 表格 Worker | Worker 镜像测试及 Web 表格转换和失败路径验证 |
| Nginx 或网关配置 | Compose 校验、网关路由和镜像构建 |
| 共享配置、CI 或未归类路径 | 全套检查 |

涉及多个范围时取并集。作为运行时输入的 Markdown（例如内置技能定义）随所属组件验证。变更路径及例外维护在 [CI 范围判定脚本](.github/scripts/pr-ci-scope.sh)。
