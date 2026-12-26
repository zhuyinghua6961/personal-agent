import { randomUUID } from 'node:crypto';
import type {
  CommandCapability, CommandEnd, CommandInvocation, CommandRecord, CommandRetry, CommandSpec, ExecutionState,
  FileCheckpoint, LocalExecution, TargetResult, TurnScope,
} from '../../frontend/user/src/desktopLocal/contract';
import { CommandRunner, describeCommand } from './local-command-process';
import { projectCommand } from './project-process';
import { LocalExecutionError, LocalExecutions, localFailure, type ExecutionPlan } from './local-execution';
import { cleanRecoveredStage, parseFileAction, prepareCommandSave, prepareFile, reconcileFile } from './local-files';
import { defaultPermission, type WorkspaceSnapshot } from './local-permissions';
import { redact, redactValue } from './local-history';
import { LocalStore } from './local-store';
import { inspectWorkspace, workspaceStatusMessage } from './local-workspace';

type CommandAttempt = LocalExecution & { command: CommandRecord };
type Step = keyof CommandRecord['steps'];
type Active = { execution: CommandAttempt; controller: AbortController; finished: Promise<void> };

const endMessage: Record<Exclude<CommandEnd, 'exited'>, string> = {
  nonzero: '命令执行失败。可核对退出码和输出。',
  signalled: '进程收到信号后停止。',
  'launch-failed': '命令未启动。请检查输入文件和命令助手。',
  timeout: '命令超过本轮执行时限，已停止。',
  cancelled: '命令已取消。',
  'sandbox-blocked': '系统隔离已阻止命令写入。保存输出或删除目标时请使用受控文件操作。',
  'sandbox-unavailable': '系统未能建立命令隔离，请检查安装版本。',
  'workspace-invalid': '本轮工作区已失效。请重新绑定目录后开始新轮次。',
  interrupted: '应用在执行期间退出。请在原轮次核对结果后重试。',
  'cleanup-unconfirmed': '命令助手异常退出，无法确认进程清理。请检查系统进程。',
};

function field(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new LocalExecutionError('INVALID', `${label}须为非空且最多 ${max} 个字符。`);
  }
  return value;
}

export function parseCommandSpec(raw: unknown): CommandSpec {
  if (!raw || typeof raw !== 'object') throw new LocalExecutionError('INVALID', '命令参数无效。');
  const { tool, input, query, save, deletePath, mcp } = raw as Partial<CommandSpec>;
  if (tool === 'date') {
    if (input !== '.' || Object.entries(raw).some(([key, value]) => key !== 'tool' && key !== 'input' && value !== undefined)) {
      throw new LocalExecutionError('INVALID', 'date 的参数固定为工具名和工作区根目录。');
    }
    return { tool, input };
  }
  const project = typeof tool === 'string' && projectCommand(tool, '');
  if (tool !== 'read' && tool !== 'count' && tool !== 'uppercase' && tool !== 'match' && tool !== 'wait' && tool !== 'probe' &&
    tool !== 'git_status' && tool !== 'git_diff' && tool !== 'rg' && !project) {
    throw new LocalExecutionError('COMMAND_UNAVAILABLE', '此命令未加入当前平台的受控命令列表。');
  }
  const usesRoot = tool === 'git_status' || tool === 'npm_test' || tool === 'npm_build';
  const spec: CommandSpec = { tool: tool!, input: usesRoot ? '.' : field(input, tool === 'wait' ? '等待秒数' : '输入路径', 4096) };
  if (tool === 'npm_script' && !/^[A-Za-z0-9][\w:.-]{0,79}$/.test(spec.input)) {
    throw new LocalExecutionError('INVALID', '请输入 package.json 中的脚本名。');
  }
  if ((tool === 'node_script' || tool === 'mcp_list' || tool === 'mcp_call') &&
    (!/\.(?:mjs|cjs|js)$/i.test(spec.input) || spec.input.split('/').some((part) => !part || part === '..' || part === '.'))) {
    throw new LocalExecutionError('INVALID', '脚本须使用工作区内相对路径，文件扩展名为 js、mjs 或 cjs。');
  }
  if (tool === 'mcp_call') {
    if (!mcp || typeof mcp.name !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(mcp.name) ||
      !mcp.arguments || Array.isArray(mcp.arguments) || typeof mcp.arguments !== 'object' ||
      Buffer.byteLength(JSON.stringify(mcp.arguments)) > 32 * 1024) {
      throw new LocalExecutionError('INVALID', '请输入有效的 MCP 工具名和 JSON 对象参数。');
    }
    spec.mcp = { name: mcp.name, arguments: mcp.arguments };
  }
  if (tool === 'wait' && (!/^\d{1,2}$/.test(spec.input) || +spec.input < 1 || +spec.input > 60)) {
    throw new LocalExecutionError('INVALID', '等待时间须为 1 至 60 秒。');
  }
  if (tool === 'match' || tool === 'rg') spec.query = field(query, '匹配文本', 256);
  if (save !== undefined) {
    if (tool === 'wait' || tool === 'probe' || !save || (save.kind !== 'create' && save.kind !== 'overwrite')) {
      throw new LocalExecutionError('INVALID', '此命令无法执行指定的保存操作。');
    }
    spec.save = { kind: save.kind, path: field(save.path, '保存路径', 4096) };
  }
  if (deletePath !== undefined) {
    if (tool === 'probe') throw new LocalExecutionError('INVALID', '隔离检查只验证阻断。');
    spec.deletePath = field(deletePath, '删除路径', 4096);
  }
  return spec;
}

export class LocalCommands {
  private readonly active = new Map<string, Active>();
  private closing = false;

  constructor(private readonly store: LocalStore, private readonly files: LocalExecutions,
    private readonly runner: Pick<CommandRunner, 'run' | 'unavailable'> & Partial<Pick<CommandRunner, 'projectUnavailable'>>,
    private readonly notify: (record: LocalExecution) => void) {
    for (const record of store.executions()) {
      if (!record.command) continue;
      if (record.command.process && !record.command.process.end) {
        record.command.process.end = 'interrupted';
        record.command.process.finishedAt = new Date().toISOString();
      }
      this.save(record, 'interrupted', endMessage.interrupted);
    }
  }

  async capability(scope: TurnScope, includeProject = true): Promise<CommandCapability> {
    if (this.closing) return { available: false, code: 'SHUTTING_DOWN', message: '应用正在退出。' };
    const workspace = this.store.executionScope(scope);
    if (!workspace.path) return { available: false, code: 'NO_WORKSPACE', message: '本轮未绑定工作区。请选择目录后开始新轮次。' };
    const status = await inspectWorkspace(workspace.path);
    if (status !== 'ready') return { available: false, code: 'WORKSPACE_INVALID', message: workspaceStatusMessage(status) + '请重新绑定后开始新轮次。' };
    if (defaultPermission(workspace, { kind: 'command', path: workspace.path }) !== 'allow') {
      return { available: false, code: 'WORKSPACE_INVALID', message: endMessage['workspace-invalid'] };
    }
    const reason = await this.runner.unavailable();
    return reason ? { available: false, code: 'PLATFORM_UNAVAILABLE', message: reason } : {
      available: true, cwd: workspace.path, ...(includeProject && { projectUnavailable: await this.runner.projectUnavailable?.() }),
    };
  }

  async start(input: CommandInvocation | CommandRetry,
    link?: { attemptId: string; stepId: string; callId: string; signal: AbortSignal }): Promise<LocalExecution> {
    const { sessionId, turnId, id } = input;
    const scope = { sessionId, turnId };
    const existing = this.store.execution(id);
    if (existing) {
      if (existing.sessionId !== sessionId || existing.turnId !== turnId || !existing.command) {
        throw new LocalExecutionError('INVALID', '执行尝试标识已被占用。');
      }
      return existing;
    }
    link?.signal.throwIfAborted();
    const capability = await this.capability(scope, false);
    link?.signal.throwIfAborted();
    if (!capability.available) throw new LocalExecutionError(capability.code, capability.message);
    // IPC calls may have overlapped during the platform and directory checks.
    const repeated = this.store.execution(id);
    if (repeated) {
      if (repeated.sessionId === sessionId && repeated.turnId === turnId && repeated.command) return repeated;
      throw new LocalExecutionError('INVALID', '执行尝试标识已被占用。');
    }
    if (this.closing || [...this.active.values()].some(({ execution }) => execution.turnId === turnId)) {
      throw new LocalExecutionError('BUSY', '本轮还有命令正在执行或等待审批。');
    }
    if (this.active.size >= 8) throw new LocalExecutionError('BUSY', '当前运行的命令过多。');
    const workspace = this.store.executionScope(scope);
    let previous: CommandAttempt | undefined;
    if ('previousId' in input) {
      const candidate = this.store.execution(input.previousId);
      if (!candidate?.command || candidate.sessionId !== sessionId || candidate.turnId !== turnId ||
        !['failed', 'interrupted', 'denied', 'expired'].includes(candidate.state) ||
        candidate.command.process?.end === 'cleanup-unconfirmed') {
        throw new LocalExecutionError('RETRY_UNAVAILABLE', '该尝试当前无法安全重试。');
      }
      if (this.store.executions(sessionId).some(({ command }) => command?.previousId === candidate.id)) {
        throw new LocalExecutionError('RETRY_UNAVAILABLE', '已有新的尝试，请从最近一次尝试继续。');
      }
      if (candidate.command.specRedacted || JSON.stringify(candidate.command.spec) !== JSON.stringify(redactValue(candidate.command.spec))) {
        throw new LocalExecutionError('RETRY_UNAVAILABLE', '原命令参数含已脱敏内容，请重新填写命令。');
      }
      previous = { ...candidate, command: candidate.command };
    }
    const spec = previous?.command.spec ?? parseCommandSpec((input as CommandInvocation).spec);
    if (projectCommand(spec.tool, spec.input)) {
      const reason = await this.runner.projectUnavailable?.();
      link?.signal.throwIfAborted();
      if (reason) throw new LocalExecutionError('PROJECT_RUNTIME_UNAVAILABLE', reason);
      const repeated = this.store.execution(id);
      if (repeated?.sessionId === sessionId && repeated.turnId === turnId && repeated.command) return repeated;
      this.store.executionScope(scope);
      if (this.closing || this.active.size >= 8 || [...this.active.values()].some(({ execution }) => execution.turnId === turnId)) {
        throw new LocalExecutionError('BUSY', '本轮还有命令正在执行或等待审批。');
      }
      if (previous && this.store.executions(sessionId).some(({ command }) => command?.previousId === previous!.id)) {
        throw new LocalExecutionError('RETRY_UNAVAILABLE', '已有新的尝试，请从最近一次尝试继续。');
      }
    }
    const execution: CommandAttempt = { ...scope, id, attemptId: id, stepId: 'command', kind: 'command', targets: [],
      results: [], events: [], artifacts: [], state: 'started',
      ...(link && { attemptId: link.attemptId, stepId: link.stepId, modelCallId: link.callId }),
      command: { spec, previousId: previous?.id, process: describeCommand(spec, capability.cwd), steps: {} } };
    this.save(execution, 'started');
    const controller = new AbortController();
    const active = { execution, controller, finished: Promise.resolve() };
    this.active.set(id, active);
    const signal = link ? AbortSignal.any([controller.signal, link.signal]) : controller.signal;
    const stopWaiting = () => {
      for (const id of Object.values(execution.command.steps)) this.files.interruptPending(id, '本轮已停止，待审批操作已失效。');
    };
    link?.signal.addEventListener('abort', stopWaiting, { once: true });
    active.finished = this.execute(execution, workspace, signal, previous).finally(() => {
      link?.signal.removeEventListener('abort', stopWaiting);
      this.active.delete(id);
    });
    void active.finished.catch((error) => console.error('Desktop command record failed:', (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN'));
    return execution;
  }

  async settled(record: LocalExecution): Promise<LocalExecution> {
    const active = this.active.get(record.id);
    if (active) {
      await active.finished;
      return active.execution;
    }
    return this.store.execution(record.id) ?? record;
  }

  invalidateInactive() {
    for (const { execution, controller } of this.active.values()) {
      try {
        this.store.executionScope(execution);
      } catch {
        if (!controller.signal.aborted) this.save(execution, 'stopping', '正在停止本轮命令并撤销待审批操作。');
        controller.abort();
      }
    }
  }

  shutdown(): Promise<PromiseSettledResult<void>[]> | undefined {
    this.closing = true;
    if (!this.active.size) return;
    for (const { execution, controller } of this.active.values()) {
      for (const id of Object.values(execution.command.steps)) this.files.interruptPending(id);
      controller.abort();
    }
    return Promise.allSettled([...this.active.values()].map(({ finished }) => finished));
  }

  private async execute(execution: CommandAttempt, workspace: WorkspaceSnapshot, signal: AbortSignal, previous?: CommandAttempt) {
    const { spec } = execution.command;
    try {
      // Reconcile every previously attempted write/delete before starting any further step.
      const save = this.resumeStep(execution, previous, 'save');
      const deletion = this.resumeStep(execution, previous, 'delete');
      const savePlan = spec.save && !save.done ? prepareCommandSave(workspace, spec.save, () => execution.command.process.stdout) : undefined;
      this.checkPreviousTarget(savePlan, save.checkpoint);
      const priorProcess = previous?.command.process;
      if (priorProcess?.end === 'exited' && (!savePlan || !priorProcess.stdoutRedacted && redact(priorProcess.stdout) === priorProcess.stdout)) {
        execution.command.process = priorProcess;
        execution.command.processFromAttemptId = previous!.command.processFromAttemptId ?? previous!.id;
        this.save(execution);
      } else {
        execution.command.process = await this.runner.run(workspace, spec, signal, (process) => {
          const starting = process.startedAt && !execution.command.process.startedAt;
          // Publish complete lines so a credential split across chunks cannot leak a prefix.
          const completeLines = (text: string) => text.slice(0, text.lastIndexOf('\n') + 1);
          execution.command.process = { ...process, stdout: completeLines(process.stdout), stderr: completeLines(process.stderr) };
          this.save(execution, starting && execution.state === 'started' ? 'running' : undefined);
        });
        this.save(execution);
      }
      const process = execution.command.process;
      if (process.end === 'cleanup-unconfirmed') return this.save(execution, 'failed', endMessage[process.end]);
      signal.throwIfAborted();
      if (process.end !== 'exited') return this.save(execution, 'failed', process.diagnostic ?? endMessage[process.end ?? 'launch-failed']);
      if (savePlan) {
        if (process.stdoutTruncated || !process.stdoutUtf8) {
          throw new LocalExecutionError('OUTPUT_UNSUITABLE', '命令输出已截断或包含非 UTF-8 字节，无法安全保存。');
        }
        if (!await this.fileStep(execution, 'save', spec.save!.kind, savePlan, signal)) return;
      }
      if (spec.deletePath && !deletion.done) {
        signal.throwIfAborted();
        const action = parseFileAction({ kind: 'delete', paths: [spec.deletePath], recursive: false });
        const plan = await prepareFile(workspace, action, signal);
        this.checkPreviousTarget(plan, deletion.checkpoint);
        if (!await this.fileStep(execution, 'delete', 'delete', plan, signal)) return;
      }
      signal.throwIfAborted();
      this.save(execution, 'succeeded');
    } catch (error) {
      if (signal.aborted) {
        const closing = this.closing;
        if (!execution.command.process.end) {
          execution.command.process.end = closing ? 'interrupted' : 'cancelled';
          execution.command.process.finishedAt = new Date().toISOString();
        }
        this.save(execution, closing ? 'interrupted' : 'cancelled', endMessage[closing ? 'interrupted' : 'cancelled']);
      } else {
        if (!execution.command.process.end) {
          execution.command.process.end = 'launch-failed';
          execution.command.process.finishedAt = new Date().toISOString();
        }
        this.save(execution, 'failed', localFailure(error).message);
      }
    }
  }

  private async fileStep(execution: CommandAttempt, stepId: Step, kind: 'create' | 'overwrite' | 'delete', plan: ExecutionPlan,
    signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const id = randomUUID();
    execution.command.steps[stepId] = id;
    this.save(execution);
    const response = await this.files.submit(execution, id, kind, plan.targets, async () => plan,
      { attemptId: execution.attemptId ?? execution.id, stepId });
    if (response.execution.state === 'pending' && !signal.aborted) this.save(execution, 'pending', '请查看本轮文件操作的审批。');
    const result = await this.files.settled(response.execution, signal);
    execution.results.push(...result.results);
    signal.throwIfAborted();
    if (result.state === 'succeeded') {
      this.save(execution, 'running');
      return true;
    }
    this.save(execution, result.state === 'denied' ? 'denied' : result.state === 'expired' ? 'expired' : 'failed',
      result.events.at(-1)?.message ?? result.results.find(({ message }) => message)?.message);
    return false;
  }

  private resumeStep(execution: CommandAttempt, previous: CommandAttempt | undefined, step: Step):
    { done: boolean; checkpoint?: FileCheckpoint } {
    const record = this.previousStep(previous, step);
    if (!record) return { done: false };
    if (record.state === 'succeeded' || record.results.some(({ effect }) => effect === 'written' || effect === 'deleted')) {
      this.retainStep(execution, step, record, record.results);
      return { done: true };
    }
    const unknown = record.results.some(({ effect }) => effect === 'unknown' || effect === 'partial');
    const checkpoint = record.checkpoint;
    if (!checkpoint && !unknown) return { done: false };
    const result = checkpoint ? reconcileFile(checkpoint) : 'unknown';
    if (checkpoint && result !== 'unknown') cleanRecoveredStage(checkpoint);
    if (checkpoint && result === 'applied') {
      this.retainStep(execution, step, record, [{ path: checkpoint.path,
        effect: checkpoint.kind === 'write' ? 'written' : 'deleted',
        message: checkpoint.kind === 'delete' ? '重试前核对时目标已不存在。' : '重试前已核对暂存版本与当前文件一致。' }]);
      return { done: true };
    }
    if (result === 'unchanged') return { done: false, checkpoint };
    throw new LocalExecutionError('RECONCILIATION_REQUIRED', '无法确认上一次文件操作的结果。请核对原轮次记录和磁盘文件后单独发起所需操作。');
  }

  private checkPreviousTarget(plan: ExecutionPlan | undefined, before: FileCheckpoint | undefined) {
    if (!before) return;
    const current = plan?.checkpoint;
    if (!current || current.path !== before.path || current.parentId !== before.parentId || current.before !== before.before) {
      throw new LocalExecutionError('TARGET_CHANGED', '原目标已变化。请核对磁盘文件后单独发起所需操作。');
    }
  }

  private retainStep(execution: CommandAttempt, step: Step, record: LocalExecution, results: TargetResult[]) {
    execution.command.steps[step] = record.id;
    execution.results.push(...results);
    this.save(execution);
  }

  private previousStep(previous: CommandAttempt | undefined, step: Step): LocalExecution | undefined {
    let command = previous?.command;
    while (command) {
      const id = command.steps[step];
      const record = id && this.store.execution(id);
      if (record) return record;
      command = command.previousId ? this.store.execution(command.previousId)?.command : undefined;
    }
  }

  private save(execution: LocalExecution, state?: ExecutionState, message?: string) {
    if (state) {
      execution.state = state;
      execution.events.push({ state, at: new Date().toISOString(), message });
    }
    this.store.saveExecution(execution);
    this.notify(execution);
  }
}
