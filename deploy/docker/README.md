# Docker 和 Nginx 部署

该配置面向 Linux 主机上的 Docker Compose v2 或更新版本。用户端与 Vue 管理端由同一个 Nginx 容器以独立域名提供。Go API、对话 worker、邀请 worker、TypeScript Agent Runtime 和 PostgreSQL 各自运行。数据库迁移先于业务进程执行。只有 Nginx 的 HTTP 和 HTTPS 端口映射到主机，可以用 `GATEWAY_BIND_IP` 绑定内网地址，已有服务占用 80 时用 `GATEWAY_HTTP_PORT` 调整 HTTP 重定向端口。

两个站点及其 API 只允许来源 `172.18.0.0/16` 和 `10.121.0.0/16`。规则使用 Nginx 看到的连接源地址，部署时应保留客户端源地址。Docker 应用网络使用 `10.250.250.0/24`，数据库网络使用 `10.250.251.0/24`。

业务请求走同源 HTTPS。用户域名开放普通 `/v1/*`，管理员域名开放 `/v1/admin/*`。两个站点都支持 `/auth/callback` 和前端路由刷新。Nginx 对 SSE 关闭代理缓冲和压缩，允许上游在 180 秒内开始或继续发送响应。两个站点都拒绝转发 `/internal/*`。

## 目标主机配置

- 以 [环境变量样例](.env.example) 为基准，在部署目录配置 `.env`。设置两个域名和 DNS，填写 PostgreSQL 密码，生成独立的 Runtime 调用令牌与配置读取令牌。已有数据库的首次导入和切换流程见 [Go 后端说明](../../backend-go/README.md#切换与回滚)。
- 在真实身份服务中为两个客户端分别注册 `https://<域名>/auth/callback`，配置各自 API audience、允许的浏览器来源和退出回调。管理客户端启用 MFA。配置邀请桥的 HTTPS URL 和令牌。邀请桥需要实现 `POST /invitations` 和 `GET /invitations/{id}`，路径相对 `INVITATION_BRIDGE_URL`。前端登录参数在构建时注入，修改这些值后需重建 gateway 镜像。
- 在 `tls/` 提供下表中的文件。公网证书需覆盖两个域名，续期后重载 Nginx。服务间请求使用 `https://gateway:8443`，由私网 Nginx 监听终止 TLS，经容器网络转发到各自的 HTTP 上游。私有 CA 的签名私钥应保存在部署目录之外。
- 在 `config/providers.yaml` 提供首版目录。可使用 [空目录样例](providers.example.yaml) 启动，之后由所有者在后台配置并发布模型。首次模型目录或模型管理请求触发导入。导入使用 `BOOTSTRAP_OWNER_SUB` 作为操作人。
- 提供写入器 `config/backend/write` 和解析器 `config/runtime/resolve.mjs`。写入器是镜像内可执行的 Linux 程序或脚本，运行 UID 为 10001，实现 Go 文档中的 `write` 和 `exists` 协议。Node 解析器由 UID 1000 运行，默认导出异步函数 `(binding, reference, signal) => Promise<string | undefined>`，其中 `binding` 含 `providerId` 和 `origin`。两端接入同一生产密钥存储并使用相同引用。配置目录挂载为只读，适配器的依赖和所需凭证需由部署环境提供。

| 路径 | 用途 |
| --- | --- |
| `tls/public-fullchain.pem`、`tls/public-key.pem` | 公网证书链和私钥 |
| `tls/internal-fullchain.pem`、`tls/internal-key.pem` | 私网服务器证书链和私钥，证书须有 `DNS:gateway` SAN |
| `tls/internal-ca.pem` | 供 Go 与 Node.js 校验私网服务器证书的 CA 证书 |

## 部署命令

在目标主机的仓库根目录执行。首次初始化空库时先启动 PostgreSQL、执行迁移并写入已验证的首位所有者 `sub`。已有库按现有账号和迁移状态接入。

```sh
cd deploy/docker
docker compose config --quiet
docker compose up -d --wait db
docker compose run --rm --build db-migrate
docker compose run --rm db-migrate /usr/local/bin/db bootstrap-owner
docker compose up -d --build
docker compose ps
```

在两个域名分别验证登录、页面刷新和公告。使用后台检验模型发布、邀请和操作日志，再用两个同账号会话验证对话 SSE 和重连。PostgreSQL 数据在 `postgres-data` 卷中，常规停止可用 `docker compose stop`。

## 内网 IP 部署

在命令中同时使用 `-f compose.yaml -f compose.ip.yaml`。两个 `PUBLIC_*_HOST` 设置为内网 IP，用户端使用 HTTPS 443，管理端使用 HTTPS 8444。使用内网 CA 签发包含该 IP SAN 的公网监听证书，客户端应信任该 CA。Keycloak 的 issuer 是 `https://<IP>/identity/realms/personal-agent`，`OIDC_ADMIN_CLIENT_CLAIM` 设置为 `azp`。

将主机、客户端、audience 和初始所有者设置导出为环境变量，然后用环境变量 `IP_ADMIN_PASSWORD` 向 `node prepare-ip-realm.mjs` 提供初始密码。生成的 `config/realm.json` 由 Keycloak 首次启动时导入，需供容器 UID 1000 读取。导入后限制该文件的访问权限。这个配置在 PostgreSQL 内创建单独的 Keycloak 数据库，并使用 Docker 卷保存模型密钥引用对应的文件。启用真实邀请桥后，通过 `--profile invitation` 启动邀请 worker。
