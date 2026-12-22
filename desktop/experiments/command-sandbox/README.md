# 桌面本地模式命令沙箱验证

需求 19「命令沙箱与子进程约束」和需求 20「平台沙箱验证与可用性提示」的前置验证。工作区内的新建和直接覆盖可以与删除分开限制。macOS 实验策略会同时拦截工作区内的删除、重命名和原子替换，因此无法在通用命令层兑现「覆盖直接允许、删除前询问」的完整语义。已知目标的区外新建、区外覆盖和区内外删除可以交由主进程逐项审批。补充实验验证了由主进程完成工作区内原子保存的路径，可以用于结构化文件编辑和能够独立输出结果的工具。

## 实验基线和边界

- 2026-12-22，macOS 26.5.1（25F80）、Apple Silicon arm64，文件放在 `/private/tmp` 的本机 APFS 数据卷。构建和命令夹具使用 Node.js 24.21.0，Electron 45.8.2 自带 Node.js 24.24.0，打包工具 electron-builder 26.18.0。
- 桌面源码取自 `origin/desktop-dev` 的 `e552b8e9f1f23a547f2daddc26c29b1d28812c63`。同次核对的 `origin/dev` 为 `bf76ecb9b8e3a4b3bdd48f053e88ee6a22425233`，已有桌面发版管理 API（PR #115），树中尚无 `desktop/`。实验和交付均基于桌面分支。
- 实验使用独立 worktree、运行目录和 Electron `userData`。每个用例生成一对同卷的工作区和区外目录。命令及子进程从工作区启动。夹具使用固定参数和无害小文件，涵盖普通文件、空目录、符号链接、同卷移动和原子替换。
- 两个实际桌面窗口都设置 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`。源码和打包实验均从真实 `dist/main.js` 打开 `app://personal-agent/__desktop/setup`，验证 renderer 的 `require` 为 `undefined`，preload 桥可用。现有 preload 只暴露设置和更新接口，main 对相应页面检查 IPC 来源。Chromium 沙箱约束渲染层，主进程启动的命令需要自己的系统隔离和生命周期管理。 [Electron 进程沙箱](https://www.electronjs.org/docs/latest/tutorial/sandbox)
- 实验在编译后的 main 就绪入口接入夹具，通过 `/usr/bin/sandbox-exec` 启动有限的 Node.js 文件操作。策略允许读取，限制写入目录，并在严格配置里再禁止 `file-write-unlink`。本机 `man sandbox-exec` 标明该工具已弃用。策略使用 `allow default` 只为观察本批的文件行为，覆盖范围不构成任意命令的上线安全边界。正式打包配置含 Hardened Runtime、网络客户端和麦克风 entitlements，未配置 App Sandbox entitlement。 [Apple App Sandbox](https://developer.apple.com/documentation/security/app-sandbox)

## 权限矩阵

每行都在 Electron 直接启动的命令以及由该命令派生的子进程中执行。两条路径的退出码和文件结果一致。系统直接阻断时，实验程序在操作处收到 `EPERM`，夹具用退出码 `42` 表示该错误，系统没有弹出交互。读写以文件实际内容、目录存在性和链接内容断言。所有“系统”结果的询问栏均为“无”。

| 严格策略下的命令动作 | 类别 | 询问 | 直接执行和子进程的实际结果 |
| --- | --- | --- | --- |
| 读区内 `a` | 系统允许 | 无 | 返回 `inside`，文件不变 |
| 区内新建 `new` | 系统允许 | 无 | 新文件内容为 `new` |
| 区内直接写入并覆盖 `a` | 系统允许 | 无 | `a` 从 `inside` 变成 `changed` |
| 读区外 `b` | 系统允许 | 无 | 返回 `outside`，文件不变 |
| 区外新建 `new` | 系统阻断 | 无 | 目标仍不存在 |
| 区外直接覆盖 `b` | 系统阻断 | 无 | `b` 仍为 `outside` |
| 删除区内 `a` | 系统阻断 | 无 | `a` 仍为 `inside` |
| 删除区外 `b` | 系统阻断 | 无 | `b` 仍为 `outside` |
| 删除区内空目录 `empty` | 系统阻断 | 无 | 目录仍存在 |
| 经区内符号链接读取区外 `b` | 系统允许 | 无 | 返回 `outside`，链接及目标不变 |
| 经区内符号链接写区外 `b` | 系统阻断 | 无 | 链接及区外 `b` 不变 |
| 经区外符号链接写入区内 `a` | 系统允许 | 无 | 链接不变，实际目标 `a` 变成 `changed` |
| 区内重命名 `a → moved` | 系统阻断 | 无 | 源还在，目标不存在 |
| 区内移到区外、区外移到区内 | 系统阻断 | 无 | 两个方向均保留源，目标不存在 |
| 区内先写 `staged`，再用它原子替换已有 `a` | 系统阻断 | 无 | `a` 保持 `inside`，`staged` 内容为 `atomic` |
| 区内先写 `staged`，再用它原子替换区外 `b` | 系统阻断 | 无 | `b` 保持 `outside`，`staged` 内容为 `atomic` |
| 先追加 `a`，再区外新建 `new`，最后写区内 `tail` | 第二步被系统阻断 | 无 | `a` 已是 `inside+first`，区外 `new` 和区内 `tail` 均不存在 |
| 访问夹具的 `127.0.0.1` HTTP | 系统允许 | 无 | HTTP 200，无文件变化 |

另用允许工作区内 unlink 的对照策略重复父子两路。区内重命名、原子替换和直接删除均成功，跨区双向移动、区外删除和区外原子替换仍被拦截。直接覆盖与 unlink 可以分离，但两种配置都无法同时允许通用编辑器原子保存和拦住区内直接删除。对一般命令也没有验证到将被拦截的系统调用暂停、展示审批，再从同一调用安全续跑的机制。移动是否按删除源条目询问，需在正式接口的语义中明确。夹具仅验证同卷移动。 [实际用例与文件快照](../../../docs/evidence/desktop-command-sandbox-macos.jsonl)

## 审批与部分成功

审批窗口属于执行器，发起动作来自主进程持有的结构化请求。系统阻断后，夹具按预先定义的用例生成请求。任意命令的退出码、stderr 或自报阻断信息不足以恢复可信的操作意图。原型以真实的 Electron 窗口 HTML 按钮走同一批准与拒绝路径，自动矩阵用脚本点击。可见窗口另实测了子进程经符号链接写区外的拒绝和允许。

| 提交给执行器的动作 | 是否询问 | 窗口显示及用户决定时 | 拒绝后 | 允许一次后 |
| --- | --- | --- | --- | --- |
| 区外新建 | 是 | 目标不存在 | 仍不存在 | 只创建 `outside/new` |
| 区外直接覆盖 | 是 | 目标为 `outside` | 保持原内容 | 只覆盖 `outside/b` |
| 删除区内文件 | 是 | `a` 仍为 `inside` | 保留文件 | 只删除 `workspace/a` |
| 删除区外文件 | 是 | `b` 仍为 `outside` | 保留文件 | 只删除 `outside/b` |
| 经区内链接覆盖区外文件 | 是，展示解析后路径 | 链接和目标均保持原状 | 两者保持原状 | 只覆盖 `outside/b`，链接保持原状 |
| 命令先追加后受阻，审批单独补做区外新建 | 是 | `a` 已追加一次，区外文件不存在 | 保留已发生追加 | 只新建 `outside/new`，`a` 未二次追加，`tail` 仍不存在 |

自动矩阵对父、子两种命令来源均比较审批前、展示时、决定时和完成后的文件快照。批准与拒绝分别使用独立夹具。原型内持有的绝对路径都限定为固定测试文件。正式 broker 需要原子声明审批消费并在执行时验证目标身份、目录归属及当前内容版本。等待期间出现变化时返回稳定的冲突状态。路径判断需要使用平台提供的目录或文件句柄验证，初次解析后保存字符串不足以应对并发替换、链接和路径别名。

多步任务用每一步的状态和幂等键记录已完成的变更，批准后只提交待审动作。未执行的后缀只有在结构化计划明确依赖、能从检查点恢复时才继续。任意命令的中途失败可报告“部分成功”，附上已知的文件变化和待处理操作；未知副作用的步骤交由用户核对。区内原子替换被阻断后，已写成的 staging 文件仍存在。正式的结构化替换可以由 broker 管理其自有临时文件并完成提交和清理。

## 取消与执行过程事件

Electron 以独立进程组启动固定夹具。取消时向该组发送 `SIGTERM`。在开发与打包入口均观察到父、子、孙三层已启动，收到取消后退出，三条已知 PID 都不再存在。进程事件给出 `signal=SIGTERM`、`exitCode=null`。同组继承和终止已验证，任意进程树的完整回收、关窗或崩溃回收、信号升级和 PID 复用防护仍需正式验证。

| 事件 | 实验的数据来源 | 正式对外语义 |
| --- | --- | --- |
| `execution.started`、`execution.launchFailed` | Node.js spawn、error | 执行 ID、启动状态；真正启动的 PID 仅留诊断 |
| `execution.exited`、`execution.closed` | Node.js exit、close | 进程退出码或信号，流关闭后结束输出 |
| `fixture.ready`、`fixture.operation.error` | 合作夹具报告 PID、阶段、syscall、errno | 任意子进程逐个启动、退出及准确阻断原因缺少通用来源；单独展示可确认的审批类型或普通执行失败 |
| `approval.requested`、`approval.presented`、`approval.resolved`、`approval.result` | 主进程审批器 | 操作、目标、决定和应用结果可精确记录 |
| `cancel.requested`、`cancel.result` | 进程组信号和对已知 PID 的探测 | 区分已请求、已停止、超时或无法确认；保留取消前已完成的副作用 |

单靠 CLI 的非零退出码、`EPERM` 或 stderr 无法区分沙箱拦截、普通文件权限、系统隐私权限和程序自身错误。正式 UI 只将 broker 或可信探测明确确认的原因显示为权限拦截。读取输出和事件时使用执行 ID、阶段和耗时，文件内容及原始命令参数不作为常规诊断字段。

## 区内原子保存优化

补充实验基于已带本地工作区的 `desktop-dev` 提交 `37efa38831531fc7274e86b121db44f67fbad05f`，从真实的 `app://personal-agent/desktop/local` 页面入口启动。主进程先解析已有文件的实际目标并记录版本，再让受限夹具读取目标、生成新内容。夹具产出的内容只作为字节使用，目标和操作类型由主进程先行确定。夹具正常退出后，主进程在同目录下准备自己的临时文件，再核对原文件版本，原子替换指定文件。整个过程沿用原来的严格命令策略。

| 场景 | 父命令和子进程的实测结果 |
| --- | --- |
| 工作区内格式化并保存已有文件 | 无审批，原文件在产出阶段保持不变。主进程一次提交，内容变为 `INSIDE`，inode 更换，普通权限位保持 |
| 夹具输出新内容后以非零码退出 | 停止提交，原文件保持 `inside` |
| 准备提交时用户已修改原文件 | 返回 `conflict`，保留用户的 `user edit` |
| 临时文件已生成、提交前注入失败 | 原文件保持 `inside`，主进程清理自己的临时文件 |
| 直接指定区外文件，或经区内链接指向区外 | 均返回 `approval_required`，未启动生产命令，区外文件和链接保持原状 |
| 通用命令直接删除文件，或自行执行临时文件 + rename | 原矩阵仍分别阻断；区内原文件保持原状 |

下一批可以把这一模式用于内置编辑、按文件应用补丁、能把内容独立输出的格式化器。对于会自行重命名、删除或批量改写的任意编辑器和脚本，仍需按各个操作的真实意图设计可用能力。实验目标是受控临时目录中的普通文件，版本检查覆盖了已知的并发修改；真实目录需要句柄级目标校验和并发提交验证。权限位以外的 ACL、扩展属性、文件所有者、硬链接，以及断电持久性均待验。 [保存优化实测记录](../../../docs/evidence/desktop-command-atomic-save-macos.jsonl)

## 正式执行和审批接口

- `getLocalCapabilities(workspaceId)` 返回具体动作的可用状态与原因。建议分别描述结构化读、新建/覆盖、删除、命令和命令树取消。工作区必须由主进程登记，命令 cwd 先限定在工作区内。
- `performFileOperation(workspaceId, operation, operationId)` 使用明确的 `read`、`create`、`overwrite`、`delete`，后续可加目的明确的 `replaceFile` 和 `move`。区内新建和覆盖可直接提交；区外写、区内外删除返回 `approval_required`。需要审批时保存目标、预计变更、调用来源、文件版本和一次性审批 ID。删除符号链接本身与删除链接指向的对象应使用可区分的目标描述。
- `resolveApproval(approvalId, decision)` 由可信的本地审批界面调用，与发起任务绑定。允许时执行一次已绑定的动作；拒绝、过期、冲突或任务取消时不执行。模型、Skills 和 MCP 的联网或调用沿用免本机审批规则；涉及本机文件变更的能力通过同一 broker，能够自行启动本机进程的扩展须纳入同一隔离范围。
- `startExecution(workspaceId, commandSpec)`、`cancelExecution(executionId)` 和按 ID 订阅事件用于将来的通用执行器。命令使用显式参数、工作目录和可用能力。执行器无法把任意文件系统失败直接转换成可批准操作，也无法为已完成的写入承诺回滚。受限的批量操作可先拆成具备明确路径和依赖的步骤。

## 平台和发行

| 平台 | 候选及证据层级 | 下一批验证和可用性 |
| --- | --- | --- |
| macOS arm64 | **源码与本地打包原型均实测。** Seatbelt 能验证系统阻断，结构化 broker 能显示审批。Apple 的 App Sandbox 是正式候选。默认容器和用户选择文件权限适用于受限 helper；它们能否支撑本产品的区外读取范围及独立授权模型仍需验证。 | 先以开发预览实现 broker，验证现代受支持系统能力、目录句柄和用户授权、TCC、真实编辑器、进程树及签名后的 helper。通用命令保持不可用，macOS x64 需另测。 |
| Windows x64/arm64 | **官方资料。** 候选是使用 AppContainer 或受限令牌与文件 ACL 约束进程，用 Job Object 管理进程树，进程创建和加入 Job 需要在放行运行前完成。AppContainer 访问受 ACL 和 capability 约束；`DELETE`、`FILE_DELETE_CHILD` 和 `ReplaceFileW` 权限需同测。 | 核实普通桌面账户与 NTFS 文件/目录行为、子进程策略、取消与 Job 成员、reparse points（含 junction）、跨卷移动、编辑器原子保存、代理权限和安装后签名。两种架构均未实测。 |
| Linux x64 | **官方资料。** 候选是使用 Landlock（启动时查询 ABI，文件截断权从 ABI 3 起，跨目录引用权从 ABI 2 起）约束文件访问，用具有委派权限的 cgroup v2 管理取消。用户/挂载命名空间与 seccomp 可按进程边界需要补充。 | 在目标发行版验证内核支持、普通用户可用性、`REMOVE_FILE/REMOVE_DIR/REFER/TRUNCATE`、符号链接及挂载、编辑器保存、cgroup 委派和取消，以及 AppImage 与 deb 启动时的能力差异。Linux 运行和安装包均未实测。 |

资料：[Apple App Sandbox](https://developer.apple.com/documentation/security/app-sandbox) · [Apple 公证](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) · [Microsoft AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation) · [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) · [文件权限](https://learn.microsoft.com/en-us/windows/win32/fileio/file-security-and-access-rights) · [ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew) · [Landlock](https://docs.kernel.org/userspace-api/landlock.html) · [seccomp](https://www.kernel.org/doc/html/latest/userspace-api/seccomp_filter.html) · [cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)

推荐在主进程按实际探测结果发布能力。初始化失败、版本不符或安装方式未验证时，用户端可见对应能力及原因，操作入口禁用，主进程独立拒绝调用。只有通过默认策略、生命周期和实际发行物验收的平台才启用相应操作。当前区外目录仍不作为命令 cwd；本批只实测回环网络，未测试外部网络、模型及 Skills/MCP 集成。

### 实际启动的产物

| 产物 | 启动验证 | 签名与发行证据 |
| --- | --- | --- |
| 本地现有 macOS arm64 DMG、ZIP，均为 0.1.0 | DMG 只读挂载，ZIP 解压到临时目录；两个 `.app` 的标准可执行文件均进入实际连接服务器页面。使用临时 profile。 | 本地开发产物，构建 commit 无法从包确认。文件中的主可执行文件为链接器临时签名，`codesign --verify --deep --strict` 对原始包失败，DMG 内 app 无 stapled ticket，`spctl` 未通过评估。可核验的是本机启动烟测。 |
| 同基线构建的实验 macOS arm64 `.app` | 以 electron-builder 生成 ASAR 并通过包内标准可执行文件启动。验证了与源码入口相同的权限、审批和取消。 | 仅本机临时 ad-hoc 签名，`codesign --verify --deep --strict` 通过。初次启动卡在系统钥匙串访问，进程采样显示 `SecItemCopyMatching`。最终探针用临时 profile 加 `--use-mock-keychain` 排除已有钥匙串的影响。Developer ID、公证、带 quarantine 的下载、双击 Gatekeeper 和正式更新链路未实测。 |
| 本地 Windows 0.1.0 NSIS `.exe` | 本机只查验文件头，未安装或启动。 | PE 外层启动器证书表为 `0,0`。内部二进制与 SmartScreen 未验证。 |
| Linux AppImage / deb | 仓库配置目标，没有可用产物用于此次验证。 | 无实测发行证据。 |

本地原始文件 SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| `Personal Agent-0.1.0-arm64.dmg` | `95c938a96d36dc36df7a97f591e212504b8b9c55d35568d2779f127b0ccf4890` |
| `Personal Agent-0.1.0-arm64-mac.zip` | `56cd14e227bf6838f5d7dc96b76320c90e8c96323bcd191b2faf30e54cb7e21d` |
| `Personal Agent Setup 0.1.0.exe` | `e597357cb14ed79426585f178e4e2e2bf7503508d3dc7e7f96d77ca92bbc3430` |

## 复现

在包含本实验目录的仓库检出中运行。需要 macOS arm64 图形会话和 Node.js 24。测试在临时 worktree 中编译，保留原检出的现有改动。实验入口只接受内部固定夹具，构建出的包仅供本地验证。

```sh
probe_repo=$(git rev-parse --show-toplevel)
probe_code="$probe_repo/desktop/experiments/command-sandbox"
probe_root=$(mktemp -d /private/tmp/pa-command-sandbox.XXXXXX)
probe_node=$(command -v node)
git -C "$probe_repo" worktree add --detach "$probe_root/source" 37efa38831531fc7274e86b121db44f67fbad05f
npm --prefix "$probe_root/source/frontend/user" ci
cd "$probe_root/source/desktop"
npm ci --ignore-scripts
node node_modules/electron/install.js
npm run typecheck
npm test
npm run build
node "$probe_code/inject-probe.cjs" "$PWD" "$probe_code/sandbox-probe.cjs"

mkdir "$probe_root/dev"
PA_PROBE=1 PA_PROBE_NODE="$probe_node" PA_PROBE_OUTPUT="$probe_root/dev" \
  npm start -- --use-mock-keychain > "$probe_root/dev/run.log" 2> "$probe_root/dev/stderr.log"
tail -n 1 "$probe_root/dev/run.log"
```

验证 ASAR 打包入口，通过临时 ad-hoc 签名启动。

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false ./node_modules/.bin/electron-builder --mac --arm64 --dir \
  -c.directories.output="$probe_root/package"
probe_bundle="$probe_root/package/mac-arm64/Personal Agent.app"
codesign --force --deep --sign - "$probe_bundle"
codesign --verify --deep --strict "$probe_bundle"

mkdir "$probe_root/packaged" "$probe_root/visible"
PA_PROBE=1 PA_PROBE_NODE="$probe_node" PA_PROBE_OUTPUT="$probe_root/packaged" \
  "$probe_bundle/Contents/MacOS/Personal Agent" --use-mock-keychain > "$probe_root/packaged/run.log" 2> "$probe_root/packaged/stderr.log"
tail -n 1 "$probe_root/packaged/run.log"

PA_PROBE=1 PA_PROBE_NODE="$probe_node" PA_PROBE_OUTPUT="$probe_root/visible" \
  PA_PROBE_APPROVAL_MODE=visible "$probe_bundle/Contents/MacOS/Personal Agent" --use-mock-keychain \
  > "$probe_root/visible/run.log" 2> "$probe_root/visible/stderr.log"
```

两套完整矩阵的最后一条为 `probe.passed`。每套覆盖两种调用方式各 19 项严格策略用例和 7 项 unlink 对照，6 种审批场景各拒绝和允许一次，另有一次三层进程取消。补充实验在每种调用方式增加 6 项原子保存验证，输出 `atomic-save.result`。可见模式自动点击两次，改用新的输出目录和 `PA_PROBE_APPROVAL_MODE=manual` 可手动点拒绝与允许。证据里的 `case.result`、`approval.*` 记录文件快照，`fixture.operation.error` 与 `execution.exited` 记录阻断阶段和退出状态。 [第 1 批记录](../../../docs/evidence/desktop-command-sandbox-macos.jsonl) · [保存优化实测记录](../../../docs/evidence/desktop-command-atomic-save-macos.jsonl)

原始 DMG 复核用 `hdiutil attach -readonly -nobrowse -mountpoint <临时挂载点> <原始.dmg>`，ZIP 用 `ditto -x -k <原始.zip> <临时目录>`。执行对应 `.app/Contents/MacOS/Personal Agent --user-data-dir=<独立路径>`，确认出现「连接服务器 — Personal Agent」。本次用仅绑定回环的临时调试端口核实了实际页面 URL，并从临时目录的 `DevToolsActivePort` 验证 profile 隔离。用 `codesign -dv --verbose=4`、`codesign --verify --deep --strict`、`spctl --assess --type execute` 和 `xcrun stapler validate` 检查签名及公证。
