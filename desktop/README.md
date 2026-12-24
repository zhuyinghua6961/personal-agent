# Personal Agent 桌面端（Electron）

基于 Electron 复用 `frontend/user` 构建产物的跨平台桌面客户端（macOS / Windows / Linux）。桌面端提供云端对话和保存在当前设备的本地项目。

## 架构概览

- **复用用户端 UI**：直接打包 `frontend/user/dist` 到 `web-dist/`，不维护第二套前端代码。
- **自定义安全协议 `app://personal-agent`**：
  - 静态资源与 SPA 路由（含 `/s` 分享页、`pdfjs-dist` WASM/Worker、`speech-processor.js`）由主进程安全提供，并阻断路径穿越。
  - `/v1/*` 请求由主进程代理转发至用户配置的 Personal Agent 服务器，无需放宽后端 CORS：
    - 透明将登录/注册/重置路由映射至现有的 `/v1/mobile/session/*` 和 `/v1/mobile/account/*`。
    - 自动剔除 `Cookie`、`Origin`、`Referer`、`Sec-Fetch-*` 头，仅注入 `Authorization: Bearer <accessToken>`。
    - `Access Token` 仅驻留主进程内存，`Refresh Token` 通过 Electron `safeStorage` 加密持久化（若 Linux 环境无系统钥匙串，则仅本次运行有效，绝不明文落盘）。
    - 遇到 `401` 时执行单飞（single-flight）刷新并安全重试原请求（含附件上传）；SSE 流（`/v1/events`）通过 `Readable.toWeb` 零缓冲流式透传。
    - 管理员账号登录（`owner` / `operator`）和 `/v1/admin/*` 接口明确提示在浏览器中打开管理后台。
- **安全边界**：`BrowserWindow` 启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；本机文件和命令 IPC 仅允许桌面主窗口的本地模式主页面调用；配置页 IPC 仅允许来自 `app://personal-agent/__desktop/setup` 调用；外链与 `/download` 均交由系统浏览器打开。
- **桌面壳能力**：单实例锁、窗口位置/尺寸记忆、系统托盘（关闭至托盘，Linux 无托盘时正常退出）、全局快捷键（macOS `⌘⇧Space`，Windows/Linux `Ctrl+Shift+Space`）、原生态应用菜单（含「切换服务器…」「检查更新…」「更新日志…」及编辑快捷键）、原生下载另存为对话框。
- **更新日志与应用内更新**：
  - 更新日志格式与移动端一致，维护在 `assets/changelog.json`（含 `versionName`、`versionCode`、`date`、`title`、`summary`、`changes`），构建与测试阶段通过 `npm run verify:changelog` 校验与 `package.json` 版本号的一致性。
  - 独立「版本与更新」窗口支持不打断对话的后台下载、HTTP Range 断点续传、暂停/继续/取消、可选 SHA-256 校验及系统安装器拉起（macOS 打开 `.dmg` / 定位 `.zip`，Windows 打开 NSIS `.exe` 并提示退出覆盖安装，Linux `.AppImage` 赋权定位 / 打开 `.deb`），并提供「浏览器下载」兜底。
  - 默认检查 `${serverOrigin}/download/desktop?platform=<os>&arch=<arch>&versionName=<ver>&versionCode=<code>`，同时支持在窗口内配置自定义 HTTPS 更新源；同时兼容**动态接口响应**（`{ updateAvailable, versionName, versionCode, notes, downloadUrl, sha256?, fileName?, releaseDate? }`）和**静态 JSON 清单**（`{ versionName, versionCode, releaseDate?, notes?, artifacts: { "darwin-arm64": { url, sha256?, fileName? }, "win32-x64": ..., "linux-x64": ... } }`）。
  - 启动 5 秒后静默检查一次；服务端未实现该接口（404）或网络不可用时不弹窗打扰。

## 本地模式

首次启动可直接创建本地项目。顶部「云端对话」进入原有服务器设置或云端登录；云端侧栏、登录页和服务器设置页均提供本地入口。应用启动时会恢复上次打开的模式和本地项目、会话。

- 侧栏按「项目 → 会话」展开。项目设置可修改名称和项目指令，会话设置可重命名或归档。从「已归档」恢复项目或单条会话。归档保留历史、目录绑定和源文件。
- 项目可绑定一个系统目录。顶部显示当前路径和检查状态。目录无法访问时可重新定位，取消选择保留原路径。解绑后仍可保存消息，运行本地命令需绑定可访问的工作区。
- 项目、会话、消息和轮次存储在 Electron `userData/local/workspace.sqlite` 中。每轮保存发起时的工作区目录和项目指令。更换目录和编辑指令只影响新轮次。后续执行器可以通过主进程的 `LocalStore.readContext(sessionId, turnId)` 读取该会话截至该轮的历史和原始快照，并在使用快照路径前重新验证访问状态。
- 登录后，本地会话可选择账号可用的模型。发送消息后流式显示回复，完成的回答写回原会话。目录、项目指令和消息上下文沿用发起时的本轮快照。尚未登录时可以保存本地消息。
- 模型能调用本机文件和受控命令、服务端搜索与网页读取、账号已启用的 Skills 和远程 MCP。Skill 可通过选择器或 `/skills <技能> <任务>` 选用。MCP 自动模式使用现有允许自动调用的连接，也可手动选择一个已启用的连接。文件副作用仍由桌面执行器审批，等待审批时可取消本轮。
- 受控命令沿用下面的安装条件和命令列表。联网走账号服务器已有的搜索和网页读取工具。符合条件的 macOS arm64 可在项目副本运行 Node MCP stdio。表格转换及创建技能依赖云端专用流程，在本地调用时返回不可用状态。

### 模型工具循环与执行记录

本地和云端模式使用同一服务器、账号、模型目录、计费及 Harness。Electron 通过现有会话入口创建或继续对话，为本地轮次附带工作区能力和项目指令快照。首次运行成功建立的云端 Session ID 会保存在本地会话上，可在管理后台的「对话轨迹」按「桌面本地」渠道及 Session ID 查询。

Harness 调用模型并派发下一步。联网、Skills 和远程 MCP 沿用云端工具路径。文件与受控命令由 Electron 按本轮工作区和设备权限处理，随后提交实际执行结果与回执，由同一个 Harness 继续本轮。云端记录模型与工具轨迹，以及脱敏和截断后的本机回执。

在原会话的消息下打开「执行过程」，可以展开每次尝试及具体步骤。等待文件审批时，步骤可定位本轮审批卡片。命令 stdout 和 stderr 分别保留最多 64 KiB，运行期间随完整行更新，退出时保留末行。复制详情与设备上的历史使用同一份脱敏内容。

`DesktopLocalBridge.executions(sessionId)` 返回本地会话的执行记录，包含轮次、尝试、状态事件及时间。模型与工具步骤可展示名称、耗时、用量、错误码、来源和实际回传的结果摘要。本机步骤包含执行、审批、文件变更与产物。

关闭应用或流中断后，可以从原轮次继续。对中断的本机写入，使用文件检查点和命令续跑核对实际效果。待审批操作在停止或重启后失效，未能确定执行结果的操作需要先核对。取消本轮后停止派发步骤，已完成的操作保留。

## 开发与验证

需要 Node.js `>= 24`。

```sh
cd desktop
npm install
npm run build      # 生成图标 + 构建 frontend/user + 编译主进程
npm run typecheck  # TypeScript 类型检查
npm test           # 配置 / 会话 / 代理 / 静态资源单测与集成测试
npm start          # 启动桌面客户端
```

从「云端对话」打开「连接服务器」界面：
- 远程服务器必须使用 `https://` 根地址（例如 `https://agent.example.com`）。
- 本地开发支持 `http://127.0.0.1:<port>` 或 `https://127.0.0.1:16481`（可按需勾选「允许本地回环自签名证书」，该选项仅对 `127.0.0.1` / `localhost` / `::1` 生效）。

## 本地文件工具

在本地模式创建项目与会话、选择项目工作区，再保存一条消息。展开该轮的「本地文件工具」，可列目录、按文件名递归查找、读 UTF-8 文本、新建文件、按唯一原文修改、覆盖或删除。相对路径使用该轮保存时的目录。更换项目目录后，新轮次使用新的绑定。绝对路径可直接用于查找工作区外的文件。

默认权限允许读取当前系统账户可访问的文件，也允许新建、修改和覆盖本轮工作区内的文件。区外写入和任意删除都需确认。审批卡展示实际路径及删除范围。允许仅对该次操作生效，审批五分钟后失效。取消轮次、应用重启或目标发生变化时，待审批操作失效。重启后如显示结果未知，请先核对磁盘再重新发起。新建或修改的文件在对应轮次提供预览、系统打开与定位。预览支持 UTF-8 文本、PDF 和常见位图。

本机执行接口位于 `desktop/src/local-permissions.ts` 和 `desktop/src/local-execution.ts`。执行器从 SQLite 取得轮次工作区快照，请求方传入会话、轮次和操作 ID。受信任的工具适配器负责解析实际效果、准备具体操作、执行前复核，并报告每个目标的结果。执行状态写回同一个本机数据库。

## 本地命令

在会话的具体轮次展开「本地命令」。通过验收的 macOS arm64 安装包可以从该轮绑定的工作区运行列表中的命令。读取普通文件无需审批，输出可通过受控文件工具新建或原子覆盖。区外保存及区内外删除会在原轮次询问。系统、安装条件或工作区不可用时，入口显示具体原因。 [命令范围与签名安装包验收](experiments/local-command-installation/README.md)

### Node 项目命令与本机 MCP

macOS 26.5.1 arm64 的签名安装版支持 `npm test`、`npm run build`、指定 npm 脚本以及 Node 脚本。需启动本机 Apple Silicon Docker Desktop，并准备仓库固定的 Linux arm64 Node 24 镜像。

```sh
docker pull --platform linux/arm64 docker.io/library/node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
```

每次命令将本轮工作区复制到临时隔离环境。进程在 `/workspace` 以非 root 身份运行，无外部联网，常见凭证文件和越界符号链接跳过复制。应用按进程预算回收容器，脚本和子进程在副本中的文件变更随容器清理。要保留文本输出，可使用「保存输出」或文件工具。项目依赖须预先准备为 Linux arm64 可用的依赖，执行器支持 256 MiB 项目副本和 32 MiB 单文件。

从「本地命令」选择「列出本机 MCP 工具」或「调用本机 MCP 工具」，提供项目内相对 `.js`、`.cjs` 或 `.mjs` 路径。一次调用为一次 stdio 初始化和工具请求。工具名、结果、错误和耗时可在执行过程中核对。联网的远程 MCP 继续通过账号现有连接。

## 打包（三端）

```sh
npm run pack        # 本地未签名目录打包检查
npm run dist:mac    # macOS: dmg + zip (arm64 / x64)
npm run dist:win    # Windows: nsis (x64 / arm64)
npm run dist:linux  # Linux: AppImage + deb (x64)
```

> **下载 Electron 二进制提示**：部分 npm 版本默认不自动执行依赖安装脚本，或直连 GitHub Releases 较慢。如果 `npm start` / `electron-builder` 提示缺少 Electron 二进制或下载超时，可在 `desktop/` 目录指定镜像后手动拉取：
>
> ```sh
> ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js
> ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm run pack
> ```
>
> **提示**：正式分发 macOS 安装包时需配置 Apple Developer 代码签名与公证（Notarization）；Windows 分发建议配置代码签名证书。当前仓库 `desktop-dev` 分支暂未改动 `.github/scripts/pr-ci-scope.sh`，后续合入 `dev` 前可按需把 `desktop/*` 加入 PR 检查范围。

## 本地模式验证

命令沙箱的 macOS 前置实验、权限矩阵及复现方式见[命令沙箱验证](experiments/command-sandbox/README.md)。
