# 桌面本地命令安装包验收

对应管理后台「桌面本地模式」18–20、25–26。基线为 `origin/desktop-dev` 的 `033f4d5`，包含项目、会话和轮次快照 #156、文件权限和审批 #160。第 1 批的开发入口及打包**原型**记录独立保留。 [命令沙箱原型](../command-sandbox/README.md)

## 安装包与能力

本次使用 Apple Development 签名、Hardened Runtime、无安全时间戳和公证的本地 DMG。安装后的应用与命令助手分别通过 `codesign --verify --strict`，应用同时通过深度校验。Electron 的 V8 在 Hardened Runtime 下需要 `allow-jit` 签名权限，渲染窗口仍使用 sandbox、context isolation 和禁用 Node 集成。 [安装包测试记录](results-macos-arm64.jsonl)

DMG SHA-256 为 `b67635a6d5a3989401c5bbbafc5e7acbac2db26a93dacf13510ca58bb08043bc`。

| 平台 | 系统、产物与本批能力 | 待确认 |
| --- | --- | --- |
| macOS arm64 | macOS 26.5.1（25F80，Darwin 25.5.0）、Electron 45.8.2，实际挂载 DMG，将 `.app` 拷贝到临时安装目录后运行。当前版本通过运行时探测才启用 `cat`、`wc -c`、`tr`、`grep -F` 和受控的等待及隔离检查。 | Developer ID 签名、公证、带 quarantine 的 Gatekeeper 安装、其他系统版本。 |
| macOS x64 | 无本机安装证据。命令入口停用。 | Intel Mac 签名安装、命令及子进程测试。 |
| Windows x64 / arm64 | 本批未安装或运行 NSIS。命令入口停用，显示尚未验证文件隔离和进程树回收。 | 系统版本、AppContainer 与 ACL、Job Object 树回收、链接与 NTFS 原子替换、安装包签名。 |
| Linux x64 | 本批未安装或运行 AppImage / deb。命令入口停用，显示平台未验收。 | 发行版和内核版本、Landlock ABI、cgroup 委派、链接和安装方式。 |

入口为桌面本地会话每轮的「本地命令」。测试用 SQLite 初始化独立项目、会话和工作区，随后通过实际 React 表单、确认弹窗和 sandboxed preload 的 IPC 发起案例。宽度为 760 px，核对审批初始焦点、Tab、Escape 和触发控件焦点恢复。启动时检查渲染层没有 Node `require`。真实模型调度留待第 5 批联调。

| 需求 | 已验证结果 |
| --- | --- |
| 18 命令与工作目录 | 项目重新绑定后仍从旧轮次的目录启动。区外普通文件和区内链接所指向的区外普通文件直接读取，工作区内保存输出直接新建或原子覆盖。核对了 `tr` 的 stdout、`grep` 的退出码 1、无输入时未启动和 stderr。工作区未绑或已移动时返回不同的原因，阻止启动。 |
| 19 系统隔离与文件审批 | 安装包启动时从助手及其子进程实测写入、经符号链接写入、删除、重命名、向区外移动及原子替换均在系统层阻断。文件代理的区外新建、覆盖和区内外删除各自验证了允许及拒绝。审批前目标均保持原状，通过链接覆盖时审批展示解析后的目标，删除链接只移除链接。受控区内覆盖时确认了 inode 更换。先保存再审批时，允许和拒绝均保留第一次已提交的文件与 inode。通用 shell、任意可执行文件、直接重命名和移动入口关闭。 |
| 20 平台可用性 | 安装包和主进程分别检查平台、系统版本、工作区及系统沙箱探测结果。安装包上观测到真实阻断、用户拒绝和执行失败三种不同结果。 |
| 25 停止与回收 | 从桌面按钮停止正在运行的命令，核对「停止中」和最终取消记录、退出信号及助手、监督进程和 `sleep` 三个 PID 消失。重复停止保持同一结果。等待审批时停止，已保存文件保留，迟到允许返回失效且目标未改变。30 秒预算到期同样回收三个进程。 |
| 26 中断与重试 | 在一轮已有保存且等待删除审批、另一轮实际运行命令时杀掉 Electron。核对两轮恢复为中断，旧审批失效，运行进程树消失。重试生成新尝试和新审批，复用已记录输出，已写入文件 inode 保持原样。单测另外模拟发布后、状态落库前退出，验证复核已提交文件，并在文件被外部改写时阻止重放。正常退出时也检查了运行进程回收。 |

## 实现取舍

- Electron 主进程保留第 3 批权限判定、审批消费和 SQLite。macOS 仅增加随安装包签名的原生助手。助手从经过目录身份复核的工作区启动固定命令，使用隔离后的子进程和生命周期管道。Electron 退出后，管道关闭，助手停止和回收已登记的进程。这个方案不增加独立服务、后台队列或本机运行时依赖。macOS 构建需要 Xcode Command Line Tools。
- 第 1 批使用 Seatbelt 的严格写入策略验证了通用命令的系统阻断。桌面助手把进程的文件写入全部拦截。目标明确的保存和删除由原文件代理执行。安装包验证产出端只给出内容，实际目标由主进程预先绑定。通用命令输出中的错误文字和退出码不会被当作审批意图。命令的启动、进程生命周期和动作审批各自保留可核对的状态。
- 第 3 批文件代理继续在最终发布前复查目录、目标身份和版本，并使用独占新建或同目录原子替换。外部同用户进程在复查和系统调用之间并发换目录仍可能影响结果。第 4 批的命令只有只读输入，权限覆盖测试集中在普通本机文件、符号链接和本机 APFS。网络卷、断电和恶意并发文件名替换待验证。
- 单个命令步骤使用 30 秒本机预算，原生助手接收同一个取消信号。受控文件审批继续采用第 3 批的有效期。取消轮次后，需另开轮次发起新命令。中断、拒绝、过期和可复核的失败可在原轮次创建新尝试。已经提交的动作保留，旧审批失效。无法核对的目标需先由用户检查，系统会阻止自动重放。

## 第 6 批事件

`LocalExecution` 以 `sessionId`、`turnId`、`attemptId` 和 `stepId` 关联。命令记录的 `command.process` 保存实际 executable、args、输入路径、cwd、启动和结束时间、durationMs、stdout、stderr、各 64 KiB 的截断标记、exitCode、signal 和 end。退出码来自回收的原生进程。系统探测阻断有单独的结束原因。命令未启动时没有 `startedAt`。重启恢复保留此前已采集的结果，未知的退出码为 `null`。

`command.steps` 指向同轮次的文件操作记录。它们保留实际目标、时间、`events[].approval` 和操作结果。`previousId` 关联旧尝试，`processFromAttemptId` 表示沿用旧命令的输出。本批可从本地会话执行记录查看摘要。第 6 批可复用 `executions(sessionId)` 与变更通知。

## 复现

在仓库根目录构建。使用本机有权限使用的 Apple Development 签名身份生成调试用 DMG。签名的分发条件以正式发版流程为准。

```sh
npm ci --prefix frontend/user
npm ci --prefix desktop
npm run build --prefix desktop
cd desktop
./node_modules/.bin/electron-builder --mac dmg --arm64 -c.mac.type=development -c.mac.timestamp=none
cd ..
```

挂载 DMG，将 `Personal Agent.app` 拷贝到临时安装目录，再校验签名并运行脚本。脚本启动独立的桌面数据目录、临时测试文件和回环调试连接，打印实际执行结果。

```sh
codesign --verify --deep --strict "/tmp/pa-install/Personal Agent.app"
PA_QA_BACKEND=/path/to/worktree-with-playwright \
  node desktop/experiments/local-command-installation/verify.mjs "/tmp/pa-install/Personal Agent.app"
```
