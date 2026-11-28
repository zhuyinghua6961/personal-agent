# 管理后台模型配置

## 本地启动与验收

需要 Node 24 和可创建 schema 的本地 PostgreSQL。分别在 `backend`、`agent-runtime`、`frontend/admin` 执行 `npm ci`。在 `backend` 运行以下命令，连接串可换成自己的开发数据库。

```sh
export TEST_DATABASE_URL=postgresql://127.0.0.1/template1
node --import tsx --test test/admin-models.test.ts
node --import tsx scripts/dev-model-config.ts
```

打开 [所有者预览](http://127.0.0.1:5181/v1/local-model-config) 或 [运营管理员预览](http://127.0.0.1:5181/v1/local-model-config?role=operator)。预览脚本提供本地签名身份、两个模拟供应商和文件密钥存储，用独立 PostgreSQL schema，退出时清理。模拟供应商接受 `local-model-key`，可用它验证密钥表单和连接测试。用 `MODEL_CONFIG_PREVIEW_PORT` 指定其他前端端口。

## 部署配置

先运行后端迁移。为 Backend 设置 `LLM_RUNTIME_URL`、`RUNTIME_SERVICE_TOKEN`、`MODEL_CONFIG_READ_TOKEN`。Runtime 配置相同的两枚服务 token，并通过 `MODEL_CONFIG_BACKEND_URL` 指向 Backend。两枚 token 由部署独立生成，分别用于 Backend 调用 Runtime 和 Runtime 读取发布版本。两项服务在生产环境通过 HTTPS 连接。

首次启用时为 Backend 设置 `MODEL_CONFIG_YAML_PATH` 和 `MODEL_CONFIG_BOOTSTRAP_ACTOR_ID`。第一次需要模型配置的请求触发一次 YAML 导入，包含 `${ENV_VAR}` 引用的密钥在 Backend 侧解析。存在当前版本后可以移除初始 YAML 配置。独立 YAML 模式继续通过 Runtime 的 `RUNTIME_CONFIG_PATH` 开启。

生产环境在两个服务分别设置绝对路径 `MODEL_CONFIG_SECRET_MODULE`。Backend 模块默认导出实现 `ModelCredentials` 的对象，提供 `write(binding, apiKey)` 和 `exists(binding, reference)`。Runtime 模块默认导出 `CredentialResolver`，接收供应商 ID、源、引用和 AbortSignal。每次写入产生不可变的密钥引用，适配器须核对供应商及源绑定，并为仍在使用的版本和可回滚版本保留相应引用。外部写入成功后如果数据库事务失败，密钥存储可能留下未引用的记录。

开发时可为两个服务设置同一绝对路径 `MODEL_CONFIG_DEV_SECRET_DIR`。此目录以权限 `0700` 保存本地模拟密钥，单个文件权限为 `0600`。私有供应商的允许源在 Runtime 的 `RUNTIME_PRIVATE_PROVIDER_ORIGINS` 配置。

目录和直接生成在调用 Runtime 前读取当前版本。云端对话在入队时固定版本，worker 从任务记录读取它。发布及回滚在同一数据库事务插入新版本、更新指针并写审计。回滚保留当前草稿。管理 API 仅公开 `hasApiKey`，私网读取才会返回密钥引用。
