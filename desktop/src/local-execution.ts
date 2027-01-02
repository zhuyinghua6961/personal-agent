import type {
  ExecutionEvent, ExecutionKind, ExecutionState, ExecutionTarget, FileChange, FileCheckpoint, FileDecision, FileResponse, LocalArtifact, LocalExecution, TargetResult, TurnScope,
} from '../../frontend/user/src/desktopLocal/contract';
import { defaultPermission, type LocalEffect, type WorkspaceSnapshot } from './local-permissions';
import { LocalStore } from './local-store';
import { LocalInputError } from './local-workspace';

export const APPROVAL_LIFETIME_MS = 5 * 60 * 1000;

type Outcome = { change?: FileChange; results?: TargetResult[]; artifacts?: LocalArtifact[]; output?: FileResponse['output'] };

// A trusted adapter binds effects and display details to a single prepared attempt.
// validate must check the original plan, including target identity and version.
export type ExecutionPlan = {
  effects: LocalEffect[];
  targets: ExecutionTarget[];
  validate: () => void;
  checkpoint?: FileCheckpoint;
  execute: (signal: AbortSignal, checkpoint: (value: FileCheckpoint) => void) => Outcome | Promise<Outcome>;
};

type Attempt = {
  controller: AbortController;
  plan?: ExecutionPlan;
  timer?: ReturnType<typeof setTimeout>;
};

export class LocalExecutionError extends LocalInputError {
  constructor(readonly code: string, message: string) { super(message); }
}

export function localFailure(error: unknown): { code: string; message: string } {
  if (error instanceof LocalExecutionError) return { code: error.code, message: error.message };
  if (error instanceof LocalInputError) return { code: 'INVALID', message: error.message };
  if (error instanceof Error && error.name === 'AbortError') return { code: 'CANCELLED', message: '操作已取消。' };
  const code = (error as NodeJS.ErrnoException)?.code ?? 'IO_ERROR';
  switch (code) {
    case 'ENOENT': return { code, message: '路径不存在或文件已移动。' };
    case 'EACCES':
    case 'EPERM': return { code, message: `系统拒绝访问（${code}）。` };
    case 'ENOTDIR': return { code, message: '路径中的某一项已不再是目录。' };
    case 'ENOSPC': return { code, message: '设备空间不足（ENOSPC）。' };
    case 'EROFS': return { code, message: '文件系统为只读（EROFS）。' };
    case 'EBUSY': return { code, message: '文件或目录正在使用（EBUSY）。' };
    case 'EEXIST': return { code, message: '目标已存在（EEXIST）。' };
    default: return { code, message: `无法完成本地文件操作（${code}）。` };
  }
}

export class LocalExecutions {
  private readonly active = new Map<string, Attempt>();
  private readonly outputs = new Map<string, NonNullable<FileResponse['output']>>();
  private readonly waiters = new Map<string, (execution: LocalExecution) => void>();
  private closed = false;

  constructor(private readonly store: LocalStore, private readonly notify: (execution: LocalExecution) => void,
    private readonly approvalLifetime = APPROVAL_LIFETIME_MS) {
    for (const record of store.executions()) {
      if (['command', 'model', 'network', 'skills', 'mcp'].includes(record.kind) || record.call) continue;
      if (['allowed', 'running'].includes(record.state)) {
        record.results = record.targets.map(({ path }) => ({ path, effect: 'unknown', message: '应用上次在执行时退出。请核对实际文件。' }));
        this.record(record, 'interrupted', '应用上次在执行时退出，结果待核对。');
      } else if (record.state === 'pending') this.expire(record, '应用已重启，原审批已过期。');
      else this.record(record, 'interrupted', '应用已重启，操作未启动。');
    }
  }

  close() {
    this.closed = true;
    for (const attempt of this.active.values()) {
      clearTimeout(attempt.timer);
      attempt.controller.abort();
    }
    this.active.clear();
    this.outputs.clear();
  }

  async submit(scope: TurnScope, id: string, kind: ExecutionKind, requested: ExecutionTarget[],
    prepare: (workspace: WorkspaceSnapshot, signal: AbortSignal) => Promise<ExecutionPlan>,
    step?: { attemptId: string; stepId: string; modelCallId?: string; batchId?: string; batchIndex?: number }): Promise<FileResponse> {
    const previous = this.lookup(scope, id);
    if (previous) return { execution: previous, output: this.outputs.get(id), repeated: true };
    if (this.active.size >= 32) throw new LocalExecutionError('BUSY', '当前本地操作过多，请先处理待审批或运行中的操作。');
    const workspace = this.store.executionScope(scope);
    const execution: LocalExecution = { sessionId: scope.sessionId, turnId: scope.turnId, id, kind, state: 'started',
      targets: requested, events: [], results: [], artifacts: [], ...step };
    this.record(execution, 'started');
    const attempt: Attempt = { controller: new AbortController() };
    this.active.set(id, attempt);
    try {
      const plan = await prepare(workspace, attempt.controller.signal);
      if (!this.active.has(id)) return { execution: this.closed ? execution : this.lookup(scope, id)! };
      execution.targets = plan.targets;
      attempt.plan = plan;
      this.store.executionScope(scope);
      const decisions = plan.effects.map((effect) => defaultPermission(workspace, effect));
      if (decisions.includes('undecided')) throw new LocalExecutionError('POLICY_UNDECIDED', '该命令工作目录的默认权限尚未定义。');
      if (decisions.includes('ask')) {
        execution.expiresAt = Date.now() + this.approvalLifetime;
        this.record(execution, 'pending', undefined, 'requested');
        attempt.timer = setTimeout(() => this.expire(execution, '审批已过期，请重新发起操作。'), this.approvalLifetime);
      } else {
        return this.execute(execution, attempt, workspace, false);
      }
    } catch (error) {
      if (!this.active.has(id)) return { execution: this.closed ? execution : this.lookup(scope, id)! };
      this.failBeforeExecution(execution, error);
    }
    return { execution };
  }

  decide({ id, sessionId, turnId, decision }: FileDecision): Promise<FileResponse> | FileResponse {
    const execution = this.lookup({ sessionId, turnId }, id);
    if (!execution) throw new LocalInputError('找不到该操作。');
    if (execution.state !== 'pending') return { execution, repeated: true };
    const attempt = this.active.get(id);
    if (!attempt || Date.now() >= execution.expiresAt!) {
      this.expire(execution, '审批已过期，请重新发起操作。');
      return { execution };
    }
    let workspace: WorkspaceSnapshot;
    try {
      workspace = this.store.executionScope(execution);
    } catch (error) {
      this.expire(execution, localFailure(error).message);
      return { execution };
    }
    if (decision === 'deny') {
      this.release(id);
      execution.results = execution.targets.map(({ path }) => ({ path, effect: 'skipped' }));
      this.record(execution, 'denied', '已按你的决定跳过此操作，可继续本轮的其他步骤。', 'deny');
      return { execution };
    }
    return this.execute(execution, attempt, workspace, true);
  }

  interruptPending(id: string, message = '应用正在退出，请在重新打开后发起新审批。') {
    const record = this.store.execution(id);
    if (record?.state === 'pending') this.expire(record, message);
  }

  async settled(execution: LocalExecution, signal: AbortSignal): Promise<LocalExecution> {
    const current = this.store.execution(execution.id)!;
    if (!['started', 'pending', 'allowed', 'running'].includes(current.state) || signal.aborted) return current;
    return new Promise((resolve) => {
      const abort = () => done(this.store.execution(current.id)!);
      const done = (terminal: LocalExecution) => {
        this.waiters.delete(current.id);
        signal.removeEventListener('abort', abort);
        resolve(terminal);
      };
      this.waiters.set(current.id, done);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  cancelTurn(scope: TurnScope): void {
    this.store.cancelExecution(scope);
    this.invalidateInactive();
  }

  invalidateInactive(): void {
    for (const id of this.active.keys()) {
      const execution = this.store.execution(id)!;
      try {
        this.store.executionScope(execution);
      } catch (error) {
        if (['allowed', 'running'].includes(execution.state)) this.active.get(id)?.controller.abort();
        else this.expire(execution, localFailure(error).message);
      }
    }
  }

  private async execute(execution: LocalExecution, attempt: Attempt, workspace: WorkspaceSnapshot, approved: boolean): Promise<FileResponse> {
    const plan = attempt.plan!;
    clearTimeout(attempt.timer);
    if (approved) this.record(execution, 'allowed', '仅允许本次。', 'allow');
    try {
      plan.validate();
      if (!approved && plan.effects.some((effect) => defaultPermission(workspace, effect) !== 'allow')) {
        throw new LocalExecutionError('TARGET_CHANGED', '原工作区状态已变化，请重新发起操作。');
      }
    } catch (error) {
      this.failBeforeExecution(execution, error);
      return { execution };
    }
    if (execution.attemptId) execution.checkpoint = plan.checkpoint;
    this.record(execution, 'running', approved ? undefined : '默认权限直接允许。');
    try {
      const outcome = await plan.execute(attempt.controller.signal, (checkpoint) => {
        if (!execution.attemptId) return;
        execution.checkpoint = checkpoint;
        this.store.saveExecution(execution);
      });
      if (this.closed) return { execution };
      execution.results = outcome.results ?? [];
      execution.artifacts = outcome.artifacts ?? [];
      execution.change = outcome.change;
      const failed = execution.results.some(({ message }) => Boolean(message));
      this.record(execution, failed ? attempt.controller.signal.aborted ? 'cancelled' : 'failed' : 'succeeded');
      if (outcome.output) {
        this.outputs.set(execution.id, outcome.output);
        if (this.outputs.size > 16) this.outputs.delete(this.outputs.keys().next().value!);
      }
      return { execution, output: outcome.output };
    } catch (error) {
      if (!this.closed) {
        const failure = localFailure(error);
        execution.results = execution.targets.map(({ path }) => ({ path, effect: 'unknown', ...failure }));
        this.record(execution, attempt.controller.signal.aborted ? 'cancelled' : 'failed', failure.message);
      }
      return { execution };
    } finally {
      this.release(execution.id);
    }
  }

  private lookup(scope: TurnScope, id: string): LocalExecution | undefined {
    const record = this.store.execution(id);
    if (record && (record.sessionId !== scope.sessionId || record.turnId !== scope.turnId)) {
      throw new LocalInputError('该操作不属于当前会话轮次。');
    }
    return record;
  }

  private failBeforeExecution(execution: LocalExecution, error: unknown) {
    const failure = localFailure(error);
    execution.results = execution.targets.map(({ path }) => ({ path, effect: 'unchanged', ...failure }));
    this.release(execution.id);
    this.record(execution, 'failed', failure.message);
  }

  private expire(execution: LocalExecution, message: string) {
    this.active.get(execution.id)?.controller.abort();
    this.release(execution.id);
    execution.results = execution.targets.map(({ path }) => ({ path, effect: 'skipped' }));
    this.record(execution, 'expired', message, execution.state === 'pending' ? 'expired' : undefined);
  }

  private release(id: string) {
    clearTimeout(this.active.get(id)?.timer);
    this.active.delete(id);
  }

  private record(execution: LocalExecution, state: ExecutionState, message?: string, approval?: ExecutionEvent['approval']) {
    const events = [...execution.events, { state, at: new Date().toISOString(), message, approval }];
    this.store.saveExecution({ ...execution, state, events });
    execution.state = state;
    execution.events = events;
    this.notify(execution);
    if (!['started', 'pending', 'allowed', 'running'].includes(state)) this.waiters.get(execution.id)?.(execution);
  }
}
