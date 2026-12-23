import { randomUUID } from 'node:crypto';
import type {
  ExecutionKind, ExecutionState, LocalExecution, LocalModelInvocation, LocalModelProgress, TurnScope,
} from '../../frontend/user/src/desktopLocal/contract';
import { LocalExecutionError, LocalExecutions } from './local-execution';
import { LocalCommands } from './local-commands';
import { displayResult, historyModelRun, redact, redactValue, visibleArguments } from './local-history';
import type { ModelCall, ModelRun, ToolResult, ToolStep } from './local-model-contract';
import { DesktopModelTools, discoverModelTools, identifyTool, type ModelCatalog } from './local-model-tools';
import { LocalInputError } from './local-workspace';
import { LocalStore } from './local-store';

const modelID = /^[a-zA-Z0-9._-]{1,128}\/[a-zA-Z0-9._-]{1,128}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maxRounds = 12;
const maxAnswer = 131072;
const maxToolOutput = 24000;
const maxHistoryBytes = 350000;
const maxRoundBytes = 1400000;

type ModelReply = { text: string; calls: ModelCall[]; usage?: Record<string, number>; shortenedToolResults?: string[] };
type DesktopRequest = (request: Request, origin: string) => Promise<Response>;
type Active = { run: ModelRun; controller: AbortController; finished: Promise<void> };

export class LocalModels {
  private readonly active = new Map<string, Active>();
  private readonly tools: DesktopModelTools;
  private closing = false;

  constructor(private readonly store: LocalStore, private readonly files: LocalExecutions, commands: LocalCommands,
    private readonly proxy: DesktopRequest, private readonly notify: (scope: TurnScope) => void,
    private readonly progress: (event: LocalModelProgress) => void, private readonly changed: (scope: TurnScope) => void = notify) {
    this.tools = new DesktopModelTools(store, files, commands);
    for (const run of store.unfinishedModelRuns()) {
      this.finish(run, 'interrupted', '应用在本轮执行期间退出。请从已记录的步骤继续。');
    }
    for (const execution of store.executions()) {
      if (!execution.call || execution.command) continue;
      this.endEvent(execution, 'interrupted', '应用退出，步骤结果可能未返回。');
    }
  }

  start(input: LocalModelInvocation, origin?: string) {
    if (!origin) throw new LocalExecutionError('SERVER_NOT_CONFIGURED', '请先连接服务器并登录。');
    if (!uuid.test(input.id) || !uuid.test(input.turnId) || !modelID.test(input.modelId) ||
      input.skillId !== undefined && (typeof input.skillId !== 'string' || input.skillId.length > 128) ||
      input.mcpConnectionId !== undefined && (typeof input.mcpConnectionId !== 'string' || !uuid.test(input.mcpConnectionId)) ||
      (input.content === undefined) === (input.previousId === undefined) ||
      input.content !== undefined && typeof input.content !== 'string') {
      throw new LocalExecutionError('INVALID', '模型轮次参数无效。');
    }
    const existing = this.store.modelRun(input.id);
    if (existing) {
      if (existing.sessionId !== input.sessionId || existing.turnId !== input.turnId || existing.modelId !== input.modelId) {
        throw new LocalExecutionError('INVALID', '执行尝试标识已被占用。');
      }
      return this.store.view();
    }
    if (this.closing || this.active.has(input.sessionId)) throw new LocalExecutionError('BUSY', '当前会话已有一轮正在执行。');
    if (this.active.size >= 8) throw new LocalExecutionError('BUSY', '当前运行的会话过多。');
    const { sessionId, turnId, id, modelId, previousId, skillId, mcpConnectionId } = input;
    let run: ModelRun = { sessionId, turnId, id, modelId, previousId, skillId, mcpConnectionId, origin, status: 'running', rounds: [] };
    if (previousId) {
      const previous = this.store.latestModelRun(input);
      if (previous?.id !== previousId || !['failed', 'interrupted'].includes(previous.status) ||
          previous.origin !== origin || previous.modelId !== modelId) {
        throw new LocalExecutionError('RETRY_UNAVAILABLE', '请在原服务器使用原模型，从最近一次失败或中断处继续。');
      }
      run = { ...historyModelRun(previous), id, previousId, status: 'running', message: undefined };
    }
    run.startedAt = new Date().toISOString();
    run.finishedAt = undefined;
    this.store.beginModelRun(run, input.content);
    const controller = new AbortController();
    const finished = this.execute(run, controller.signal).finally(() => this.active.delete(sessionId));
    this.active.set(sessionId, { run, controller, finished });
    void finished.catch(() => console.error('Desktop model step could not be persisted.'));
    return this.store.view();
  }

  invalidateInactive() {
    for (const { run, controller } of this.active.values()) {
      try { this.store.executionScope(run); } catch { controller.abort(); }
    }
  }

  shutdown() {
    this.closing = true;
    for (const { run, controller } of this.active.values()) {
      for (const { steps } of run.rounds) for (const step of steps) {
        if (step.started && !step.result) this.files.interruptPending(step.id);
      }
      controller.abort();
    }
    return this.active.size ? Promise.allSettled([...this.active.values()].map(({ finished }) => finished)) : undefined;
  }

  private async execute(run: ModelRun, cancellation: AbortSignal) {
    const deadline = new AbortController();
    const signal = AbortSignal.any([cancellation, deadline.signal]);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const config = await this.json<{ accountId: string; webAvailable: boolean; turnTimeoutMs?: number }>(run, '/v1/desktop/capabilities', signal);
      if (!config.accountId || (run.accountId && run.accountId !== config.accountId)) {
        throw new LocalExecutionError('ACCOUNT_CHANGED', '请切回本轮原账号再继续。');
      }
      run.accountId = config.accountId;
      const { turnTimeoutMs } = config;
      if (typeof turnTimeoutMs === 'number' && Number.isSafeInteger(turnTimeoutMs) && turnTimeoutMs > 0 && turnTimeoutMs <= 2147483647) {
        timeout = setTimeout(() => deadline.abort(), turnTimeoutMs);
      }
      if (!run.definitions) {
        const [skills, mcp] = await Promise.all([
          this.json<{ skills: ModelCatalog['skills'] }>(run, '/v1/skills', signal),
          this.json<ModelCatalog['mcp']>(run, '/v1/mcp/connections', signal),
        ]);
        this.check(run, signal);
        if (run.mcpConnectionId && !mcp.items.some((item) => item.id === run.mcpConnectionId && item.enabled && item.tools.length)) {
          throw new LocalExecutionError('MCP_UNAVAILABLE', '此 MCP 连接已失效或没有可用工具，请检查连接设置。');
        }
        discoverModelTools(run, config.webAvailable, skills.skills, mcp);
        this.store.saveModelRun(run);
      }
      const context = this.store.readContext(run.sessionId, run.turnId);
      const messages = readMessages(context.turns);
      const selectedSkill = run.skillId ? await this.loadSelectedSkill(run, signal) : undefined;
      const instructions = [context.instructions, context.workspacePath && 'Workspace: ' + context.workspacePath,
        selectedSkill && 'Selected Skill instructions:\n' + selectedSkill.instructions,
        'Use workspace-relative paths for local deliverables unless the user specifies a path.',
        !config.webAvailable && 'The account server has no configured web tools.',
        'MCP tools in the catalog are remote. The desktop command helper currently cannot host MCP stdio servers.']
        .filter(Boolean).join('\n\n');
      const inherited = new Set(run.rounds.flatMap(({ steps }) => steps));
      for (;;) {
        for (const { steps } of run.rounds) {
          for (const step of steps) {
            if (!step.result) await this.dispatch(run, step, signal, inherited);
          }
        }
        this.check(run, signal);
        if (await this.model(run, messages, instructions, signal)) return;
        this.progress({ sessionId: run.sessionId, turnId: run.turnId, attemptId: run.id, text: '' });
      }
    } catch (error) {
      if (deadline.signal.aborted) this.finish(run, 'failed', '本轮超过执行时限。可从已记录步骤继续。');
      else if (signal.aborted) this.finish(run, this.closing ? 'interrupted' : 'cancelled',
        this.closing ? '应用已停止本轮，可重新打开后继续。' : '本轮已停止。');
      else this.finish(run, 'failed', modelFailure(error).message);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async loadSelectedSkill(run: ModelRun, signal: AbortSignal) {
    if (run.selectedSkill) return run.selectedSkill;
    const event = this.event(run, 'skills', run.skillId!);
    try {
      const response = await this.toolRequest(run, event.id, { kind: 'skill', value: run.skillId }, signal);
      const result = readSkill(response);
      this.check(run, signal);
      run.selectedSkill = result;
      this.store.saveModelRun(run);
      event.call!.name = result.name;
      this.endEvent(event, 'succeeded', undefined, { result: result.name + ' · ' + result.version });
      return result;
    } catch (error) {
      this.failEvent(event, error, signal);
      throw error;
    }
  }

  private async model(run: ModelRun, messages: { role: string; content: string }[], instructions: string,
    signal: AbortSignal): Promise<boolean> {
    const event = this.event(run, 'model', run.modelId, 'started');
    try {
      const rounds = run.rounds.map(({ text, steps }) => ({
        text, calls: steps.map(({ call }) => call),
        results: steps.map(({ result }) => JSON.stringify(result)),
      }));
      if (Buffer.byteLength(JSON.stringify(rounds)) > maxRoundBytes || instructions.length > 20000) {
        throw new LocalExecutionError('CONTEXT_LIMIT', '本轮工具资料超出可提交的上下文上限。');
      }
      this.check(run, signal);
      this.startEvent(event);
      const response = await this.request(run, '/v1/desktop/model', signal, {
        ...scope(run, event.id), messages,
        tools: { definitions: run.rounds.length < maxRounds ? run.definitions : [], instructions, rounds },
      });
      const answer = await readModelReply(response, signal, (text) => {
        this.progress({ sessionId: run.sessionId, turnId: run.turnId, attemptId: run.id, text });
      });
      this.check(run, signal);
      if (answer.calls.length && run.rounds.length >= maxRounds) {
        throw new LocalExecutionError('TOOL_LIMIT', '本轮已达到工具调用上限。');
      }
      this.completeEvent(event, 'succeeded', undefined, {
        result: answer.calls.length ? '计划调用：' + answer.calls.map(({ name }) => name).join('、') : '已返回回答',
        usage: answer.usage, shortenedToolResults: answer.shortenedToolResults,
        references: run.rounds.flatMap(({ steps }) => steps.flatMap(({ reference, call }) => reference ? [{
          ...reference, clipped: reference.clipped || answer.shortenedToolResults?.includes(call.id),
        }] : [])),
      });
      const done = !answer.calls.length;
      if (done) {
        run.status = 'succeeded';
        run.finishedAt = new Date().toISOString();
      } else run.rounds.push({ text: answer.text, steps: answer.calls.map((call) => ({ id: randomUUID(), call })) });
      this.store.commitModelStep(run, event, done ? answer.text : undefined);
      this.notify(event);
      if (done) this.changed({ sessionId: run.sessionId, turnId: run.turnId });
      return done;
    } catch (error) {
      this.failEvent(event, error, signal);
      throw error;
    }
  }

  private async dispatch(run: ModelRun, step: ToolStep, signal: AbortSignal, inherited: Set<ToolStep>) {
    this.check(run, signal);
    const tool = identifyTool(run, step);
    const event = this.event(run, tool.kind, tool.label, 'started', step.call.id);
    let result: ToolResult;
    let reused = false;
    let reusedExecutionId: string | undefined;
    try {
      // A retry resumes the original transcript. If the model repeats a previously completed
      // side-effecting call, return its existing outcome instead of doing the work again.
      const previous = [...inherited].find((candidate) => candidate !== step && candidate.result &&
        candidate.call.name === step.call.name && comparable(candidate.call.arguments) ===
          comparable(candidate.argumentsRedacted ? visibleArguments(step.call.arguments) : step.call.arguments));
      if (step.argumentsRedacted) {
        throw new LocalExecutionError('TOOL_ARGUMENTS_REDACTED', '原工具参数含已脱敏内容，本次未重新执行。');
      }
      if (previous && !inherited.has(step) && ['command', 'create', 'overwrite', 'modify', 'delete', 'mcp'].includes(tool.kind)) {
        if (previous.argumentsRedacted) {
          throw new LocalExecutionError('TOOL_ARGUMENTS_REDACTED', '已有含脱敏参数的同类操作，请核对实际结果后重新发起。');
        }
        reused = true;
        reusedExecutionId = this.store.execution(previous.id)?.id;
        result = previous.result!;
      } else if (tool.kind === 'command') {
        result = await this.tools.command(run, step, tool.args, signal);
      } else if (!['mcp', 'network', 'skills'].includes(tool.kind)) {
        result = await this.tools.file(run, step, tool.kind as Parameters<DesktopModelTools['file']>[2], tool.args, signal);
      } else if (step.started && tool.kind === 'mcp') {
        result = { status: 'interrupted', code: 'MCP_RESULT_UNKNOWN', message: '上一次 MCP 调用的结果未知，请先核对远程系统。' };
      } else {
        step.started = true;
        this.store.saveModelRun(run);
        result = await this.remote(run, event, step.call.name, tool, signal);
      }
    } catch (error) {
      const failure = modelFailure(error);
      result = { status: signal.aborted ? 'cancelled' : 'failed', ...failure };
    }
    if (tool.kind === 'skills' && result.status === 'succeeded') {
      event.call!.name = (result.result as ModelRun['selectedSkill'])?.name ?? event.call!.name;
    }
    const execution = this.store.execution(step.id);
    reused ||= !!execution?.attemptId && execution.attemptId !== run.id;
    if (!signal.aborted || result.status === 'succeeded' || result.status === 'denied') {
      step.result = boundResult(result);
      step.historyResult = boundResult(redactValue(result));
      const path = execution?.results.find(({ effect }) => effect === 'read')?.path;
      if (result.status === 'succeeded' && path) {
        const output = (result.result as { output?: { truncated?: boolean } } | undefined)?.output;
        step.reference = { name: path, executionId: execution!.id,
          clipped: output?.truncated || (step.result.result as { truncated?: boolean } | undefined)?.truncated };
      }
      this.store.saveModelRun(run);
    }
    this.endEvent(event, signal.aborted && this.closing && result.status === 'cancelled' ? 'interrupted' : result.status, result.message, {
      code: result.code,
      ...(tool.kind === 'skills' && result.status === 'succeeded' ? {
        result: event.call!.name + ' · ' + (result.result as NonNullable<ModelRun['selectedSkill']>).version,
      } : !execution || ['mcp', 'network'].includes(tool.kind) ? displayResult(result.result) : {}),
      sources: result.sources?.slice(0, 30), executionId: execution?.id ?? reusedExecutionId, reused,
    });
    this.check(run, signal);
  }

  private async remote(run: ModelRun, event: LocalExecution, name: string, { kind, args, remote }: ReturnType<typeof identifyTool>,
    signal: AbortSignal): Promise<ToolResult> {
    const value = kind === 'skills' ? args.id : name === 'web_search' ? args.query : args.url;
    if (!remote && kind === 'mcp') return {
      status: 'failed', code: name === 'mcp_stdio' ? 'LOCAL_MCP_UNAVAILABLE' : 'MCP_TOOL_UNAVAILABLE',
      message: name === 'mcp_stdio' ? '当前版本的受控命令助手没有通过 MCP 子进程验收。' : '当前账号没有可用的此 MCP 工具。',
    };
    this.startEvent(event);
    const response = await this.toolRequest(run, event.id, remote
      ? { kind: 'mcp', ...remote, arguments: args }
      : { kind: kind === 'skills' ? 'skill' : name, value }, signal);
    if (response.code) return { status: 'failed', code: response.code, message: response.message ?? '联网工具调用失败。' };
    if (kind === 'skills') {
      const skill = readSkill(response);
      return { status: 'succeeded', result: skill };
    }
    const sources = kind === 'network' && Array.isArray(response.result)
      ? response.result.flatMap((item) => typeof item?.url === 'string' && typeof item?.title === 'string'
        ? [{ url: item.url, title: item.title }] : [])
      : undefined;
    return { status: 'succeeded', result: response.result, sources };
  }

  private check(run: ModelRun, signal: AbortSignal) {
    signal.throwIfAborted();
    this.store.executionScope(run);
  }

  private finish(run: ModelRun, status: ModelRun['status'], message: string) {
    run.status = status;
    run.message = redact(message);
    run.finishedAt = new Date().toISOString();
    this.store.saveModelRun(run);
    this.changed({ sessionId: run.sessionId, turnId: run.turnId });
  }

  private event(run: ModelRun, kind: ExecutionKind, name: string, state: 'started' | 'running' = 'running', callID?: string): LocalExecution {
    const id = randomUUID();
    const record: LocalExecution = { sessionId: run.sessionId, turnId: run.turnId, id, kind, state,
      attemptId: run.id, stepId: id, targets: [], results: [], artifacts: [],
      call: { name, id: callID }, events: [{ state, at: new Date().toISOString() }] };
    this.store.saveExecution(record);
    this.notify(record);
    return record;
  }

  private startEvent(record: LocalExecution) {
    record.state = 'running';
    record.events.push({ state: 'running', at: new Date().toISOString() });
    this.store.saveExecution(record);
    this.notify(record);
  }

  private endEvent(record: LocalExecution, state: ExecutionState, message?: string, details?: Partial<NonNullable<LocalExecution['call']>>) {
    this.completeEvent(record, state, message, details);
    this.store.saveExecution(record);
    this.notify(record);
  }

  private completeEvent(record: LocalExecution, state: ExecutionState, message?: string, details?: Partial<NonNullable<LocalExecution['call']>>) {
    record.state = state;
    const now = new Date();
    record.call = { ...record.call!, ...details, durationMs: Math.max(0, now.getTime() - Date.parse((record.events.find(({ state }) => state === 'running') ?? record.events[0]).at)) };
    record.events.push({ state, at: now.toISOString(), message });
  }

  private failEvent(record: LocalExecution, error: unknown, signal: AbortSignal) {
    const failure = modelFailure(error);
    this.endEvent(record, signal.aborted ? this.closing ? 'interrupted' : 'cancelled' : 'failed', failure.message, { code: failure.code });
  }

  private async request(run: ModelRun, path: string, signal: AbortSignal, body?: object) {
    signal.throwIfAborted();
    const response = await this.proxy(new Request('app://personal-agent' + path, {
      signal, ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }), run.origin);
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined);
      throw new LocalExecutionError(payload?.error?.code ?? 'SERVER_UNAVAILABLE',
        payload?.error?.message ?? '服务器未能完成请求。');
    }
    return response;
  }

  private async json<T>(run: ModelRun, path: string, signal: AbortSignal, body?: object): Promise<T> {
    const response = await this.request(run, path, signal, body);
    return response.json() as Promise<T>;
  }

  private toolRequest(run: ModelRun, id: string, input: object, signal: AbortSignal) {
    return this.json<{ result?: unknown; code?: string; message?: string }>(run, '/v1/desktop/tool', signal,
      { ...scope(run, id), ...input });
  }
}

function comparable(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), (_, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
  } catch { return raw; }
}

function readSkill(response: { result?: unknown }) {
  const skill = response.result as ModelRun['selectedSkill'];
  if (!skill || typeof skill.name !== 'string' || typeof skill.version !== 'string' || typeof skill.instructions !== 'string') {
    throw new LocalExecutionError('SKILL_UNAVAILABLE', '无法读取此技能的指令。');
  }
  return skill;
}

function modelFailure(error: unknown) {
  if (error instanceof LocalExecutionError) return { code: error.code, message: error.message };
  if (error instanceof LocalInputError) return { code: 'INVALID', message: error.message };
  if (error instanceof Error && error.name === 'AbortError') return { code: 'CANCELLED', message: '操作已取消。' };
  return { code: 'DESKTOP_STEP_FAILED', message: '未收到完整结果。请查看本轮记录后重试。' };
}

function boundResult(result: ToolResult): ToolResult {
  if (Buffer.byteLength(JSON.stringify(result)) <= maxToolOutput) return result;
  return { ...result, result: { excerpt: JSON.stringify(result.result).slice(0, 6500), truncated: true } };
}

function scope(run: ModelRun, stepId: string) {
  return { sessionId: run.sessionId, turnId: run.turnId, attemptId: run.id, stepId, modelId: run.modelId, accountId: run.accountId };
}

function readMessages(turns: ReturnType<LocalStore['readContext']>['turns']) {
  const messages: { role: string; content: string }[] = [];
  let bytes = 0;
  for (const turn of turns.slice(-50).reverse()) {
    const pair = turn.messages.map(({ role, content }) => ({ role, content }));
    const size = Buffer.byteLength(JSON.stringify(pair));
    if (messages.length && bytes + size > maxHistoryBytes) break;
    messages.unshift(...pair);
    bytes += size;
  }
  return messages;
}

export async function readModelReply(response: Response, signal: AbortSignal, progress: (text: string) => void): Promise<ModelReply> {
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new LocalExecutionError('MODEL_STREAM_INVALID', '服务器没有返回模型事件流。');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let shortenedToolResults: string[] | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > 2 << 20) throw new LocalExecutionError('MODEL_STREAM_INVALID', '模型事件超出大小上限。');
      let separator = /\r?\n\r?\n/u.exec(buffer);
      while (separator) {
        const lines = buffer.slice(0, separator.index).split(/\r?\n/u);
        buffer = buffer.slice(separator.index + separator[0].length);
        const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
        const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (data) {
          const frame = JSON.parse(data);
          if (event === 'delta' && typeof frame.text === 'string') {
            text += frame.text;
            if (text.length > maxAnswer) throw new LocalExecutionError('MODEL_OUTPUT_LIMIT', '模型输出超出本机记录上限。');
            progress(text);
          } else if (event === 'context' && Array.isArray(frame.shortenedToolResults)) {
            shortenedToolResults = frame.shortenedToolResults.filter((id: unknown) => typeof id === 'string').slice(0, 192);
          } else if (event === 'error') {
            throw new LocalExecutionError(frame.error?.code ?? 'MODEL_FAILED', frame.error?.message ?? '模型调用失败。');
          } else if (event === 'done') {
            const calls: ModelCall[] = frame.calls ?? [];
            if (!Array.isArray(calls) || calls.length > 16 || calls.some((call) => !call ||
              typeof call.id !== 'string' || !/^[\w-]{1,200}$/u.test(call.id) ||
              typeof call.name !== 'string' || !/^[\w-]{1,64}$/u.test(call.name) ||
              typeof call.arguments !== 'string' || Buffer.byteLength(call.arguments) > 131072) ||
              new Set(calls.map(({ id }) => id)).size !== calls.length) {
              throw new LocalExecutionError('MODEL_TOOL_CALL_INVALID', '模型返回了无效的工具调用。');
            }
            if (!text.trim() && !calls.length) throw new LocalExecutionError('EMPTY_ANSWER', '模型没有返回可用的回答。');
            return { text, calls, usage: frame.usage ?? undefined, shortenedToolResults };
          }
        }
        separator = /\r?\n\r?\n/u.exec(buffer);
      }
    }
    throw new LocalExecutionError('MODEL_STREAM_INTERRUPTED', '模型连接已中断。本轮可从已记录步骤继续。');
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
