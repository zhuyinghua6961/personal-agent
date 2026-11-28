# 管理后台

管理后台是独立的 React、TypeScript 和 Vite 应用。页面由 `src/App.tsx` 注册。模型和公告分别在 `src/features/models/index.tsx` 和 `src/features/announcements/index.tsx` 导出默认 React 组件，接收 `src/api.ts` 导出的 `AdminPageProps`。对应模块文件可用时自动挂载。

`AdminPageProps` 提供 `account`（`GET /v1/admin/me` 的 `{id,email,role}`）以及 `api<T>(path, options?)`。传入 `/v1/admin/...` 路径。`options` 使用标准 `RequestInit`，含 JSON 请求体时可用 `JSON.stringify`。公共客户端附加当前 access token，并把标准错误响应包装成带 `status`、`code` 和 `requestId` 的 `ApiError`。`account.role` 为 `operator` 或 `owner`，用来控制页面内操作的显示。服务端仍负责授权。

## 本地启动

先按 [后端启动说明](../../backend/README.md) 准备 PostgreSQL、安装后端依赖、执行迁移并初始化首位所有者。使用后台专用的身份替身代替同端口的 `npm run dev:jwks`。在 `backend/` 中用三个终端分别启动。

```sh
node --env-file-if-exists=.env --import tsx src/features/admin-accounts/dev-identity.ts
```

```sh
npm run dev
```

```sh
INVITATION_BRIDGE_URL=http://127.0.0.1:4001/bridge/ INVITATION_BRIDGE_TOKEN=local-invitation-bridge \
  node --env-file-if-exists=.env --import tsx src/features/admin-accounts/worker.ts
```

在 `frontend/admin/` 中安装并启动客户端。

```sh
npm ci
cp .env.example .env.local
npm run dev
```

打开 [本地管理后台](http://127.0.0.1:5180)，在身份替身页面选择所有者。普通账号第一次尝试进入管理后台时会建档，所有者随后可在账号页为其授予运营管理员角色。在邀请窗口中可观察待发送和已发送状态。拿到邀请 ID 后，调用下列本地接口模拟接受。

```sh
curl -X POST -H 'Authorization: Bearer local-invitation-bridge' \
  "http://127.0.0.1:4001/bridge/invitations/${INVITATION_ID}/accept"
```

生产环境同源托管后台静态资源和 `/v1` API，并将前端页面路由（含 `/auth/callback`）回退到 `index.html`。构建时配置 `VITE_OIDC_*`，在身份服务注册管理员客户端、回调地址、管理 API audience 和 MFA。若身份服务使用 `resource` 参数申请受众，将 `VITE_OIDC_AUDIENCE_PARAMETER` 设为 `resource`。
