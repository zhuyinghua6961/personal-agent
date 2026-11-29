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
