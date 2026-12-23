import { randomUUID } from 'node:crypto';
import type { CommandSpec, FileCheckpoint, FileResponse, LocalExecution, LocalFileAction } from '../../frontend/user/src/desktopLocal/contract';
import { LocalCommands, parseCommandSpec } from './local-commands';
import { LocalExecutionError, LocalExecutions } from './local-execution';
import { cleanRecoveredStage, parseFileAction, prepareFile, reconcileFile, requestedTargets } from './local-files';
import type { ModelRun, ToolDispatch, ToolResult, ToolStep } from './local-model-contract';
import { LocalStore } from './local-store';

type RemoteDiscovery = { available: boolean; items: {
  id: string; name: string; enabled: boolean; automatic: boolean; revision: number;
  tools: { name: string; title: string; description?: string; input: Record<string, unknown> }[];
}[] };
type Skill = { id: string; name: string; description: string };

const string = { type: 'string' };
function schema(properties: Record<string, unknown>, required: string[]) {
  return { type: 'object', properties, required, additionalProperties: false };
}
const fileTools = {
  list_files: ['list', 'List entries in a local directory.'],
  find_files: ['search', 'Find local files by filename.'],
  read_file: ['read', 'Read UTF-8 text from a local file.'],
  create_file: ['create', 'Create a new local UTF-8 text file.'],
  overwrite_file: ['overwrite', 'Replace an existing local file atomically with UTF-8 text.'],
  modify_file: ['modify', 'Replace a unique text fragment in a local file.'],
  delete_files: ['delete', 'Request deletion of local paths. User confirmation is required.'],
} as const;

export function discoverModelTools(run: ModelRun, web: boolean, skills: Skill[], mcp: RemoteDiscovery) {
  run.definitions = Object.entries(fileTools).map(([name, [kind, description]]) => {
    const properties = kind === 'delete' ? { paths: { type: 'array', items: string }, recursive: { type: 'boolean' } }
      : { path: string, ...(kind === 'search' && { query: string }), ...(kind === 'modify' && { find: string }),
        ...(['create', 'overwrite', 'modify'].includes(kind) && { content: string }) };
    return { name, description, schema: schema(properties, Object.keys(properties)) };
  });
  run.definitions.push({
    name: 'run_command',
    description: 'Run a supported command from the bound workspace. A platform or workspace without command support returns an error. Optional save and delete use file permissions.',
    schema: schema({
      tool: { type: 'string', enum: ['read', 'count', 'uppercase', 'match', 'wait'] },
      input: string, query: string, save: schema({ kind: { type: 'string', enum: ['create', 'overwrite'] }, path: string }, ['kind', 'path']),
      deletePath: string,
    }, ['tool', 'input']),
  });
  if (web) run.definitions.push(
    { name: 'web_search', description: 'Search public web sources for a query. Avoid sending private local data.', schema: schema({ query: string }, ['query']) },
    { name: 'web_fetch', description: 'Read a public web page and return its source URL and text.', schema: schema({ url: string }, ['url']) },
  );
  if (skills.length) run.definitions.push({
    name: 'use_skill',
    description: 'Load an installed Skill into this task. Read its instructions then use the applicable tools.',
    schema: schema({ id: { type: 'string', enum: skills.slice(0, 24).map(({ id }) => id),
      description: skills.slice(0, 24).map(({ id, name }) => id + ' ' + name).join('，').slice(0, 800) } }, ['id']),
  });
  run.remote = {};
  for (const connection of mcp.available ? mcp.items.filter((item) => item.enabled &&
    (run.mcpConnectionId ? run.mcpConnectionId === item.id : item.automatic)) : []) {
    for (const tool of connection.tools) {
      if (run.definitions.length >= 40) return;
      const name = 'mcp_' + Object.keys(run.remote).length;
      const label = connection.name + ' / ' + tool.name;
      run.remote[name] = { connectionId: connection.id, revision: connection.revision, tool: tool.name, label };
      run.definitions.push({ name, description: (label + ' ' + (tool.description ?? tool.title)).slice(0, 500), schema: tool.input });
    }
  }
}

export function identifyTool(run: ModelRun, step: ToolStep): ToolDispatch {
  const { name } = step.call;
  const file = Object.hasOwn(fileTools, name) ? fileTools[name as keyof typeof fileTools][0] : undefined;
  const remote = run.remote && Object.hasOwn(run.remote, name) ? run.remote[name] : undefined;
  let args: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(step.call.arguments);
    if (value && typeof value === 'object' && !Array.isArray(value)) args = value as Record<string, unknown>;
  } catch { /* Report malformed arguments via the existing validators. */ }
  if (file) return { kind: file, label: name, args };
  if (name === 'run_command') return { kind: 'command', label: typeof args.tool === 'string' ? args.tool : name, args };
  if (name === 'use_skill') return { kind: 'skills', label: typeof args.id === 'string' ? args.id : name, args };
  if (name === 'web_search' || name === 'web_fetch') return { kind: 'network', label: name, args };
  return { kind: 'mcp', label: remote?.label ?? name, args, remote };
}

export class DesktopModelTools {
  constructor(private readonly store: LocalStore, private readonly files: LocalExecutions, private readonly commands: LocalCommands) {}

  async file(run: ModelRun, step: ToolStep, kind: LocalFileAction['kind'], args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const action = parseFileAction({ ...args, kind });
    const previous = this.store.execution(step.id);
    let unchanged: FileCheckpoint | undefined;
    if (previous) {
      if (previous.state === 'succeeded' && !['list', 'search', 'read'].includes(kind)) return fileResult(previous);
      if (previous.state === 'denied') return fileResult(previous);
      const uncertain = previous.results.some(({ effect }) => ['unknown', 'partial'].includes(effect));
      if (uncertain && !['list', 'search', 'read'].includes(kind)) {
        const checkpoint = previous.checkpoint;
        const state = checkpoint ? reconcileFile(checkpoint) : 'unknown';
        if (checkpoint && state === 'applied') {
          cleanRecoveredStage(checkpoint);
          return { status: 'succeeded', result: { recovered: true, path: checkpoint.path } };
        }
        if (checkpoint && state === 'unchanged') {
          cleanRecoveredStage(checkpoint);
          unchanged = checkpoint;
        } else {
          throw new LocalExecutionError('RECONCILIATION_REQUIRED', '请核对上次本机文件操作的实际结果。');
        }
      }
      if (!unchanged && !['list', 'search', 'read'].includes(kind) && previous.state !== 'expired') return fileResult(previous);
    }
    signal.throwIfAborted();
    const id = previous ? randomUUID() : step.id;
    // Save the new file operation ID before any possible write.
    step.id = id;
    this.store.saveModelRun(run);
    const response = await this.files.submit(run, id, kind, requestedTargets(action),
      async (workspace, localSignal) => {
        const plan = await prepareFile(workspace, action, AbortSignal.any([signal, localSignal]));
        if (unchanged && (!plan.checkpoint || plan.checkpoint.path !== unchanged.path ||
            plan.checkpoint.parentId !== unchanged.parentId || plan.checkpoint.before !== unchanged.before)) {
          throw new LocalExecutionError('TARGET_CHANGED', '上次操作的目标已变化。请先核对磁盘。');
        }
        return { ...plan, execute: (executionSignal, checkpoint) =>
          plan.execute(AbortSignal.any([signal, executionSignal]), checkpoint) };
      },
      { attemptId: run.id, stepId: id, modelCallId: step.call.id });
    const execution = await this.files.settled(response.execution, signal);
    if (signal.aborted) this.files.interruptPending(id, '本轮已停止，待审批操作已失效。');
    return fileResult(execution, response.output);
  }

  async command(run: ModelRun, step: ToolStep, raw: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const spec: CommandSpec = parseCommandSpec(raw);
    if (spec.tool === 'probe') throw new LocalExecutionError('COMMAND_UNAVAILABLE', '此操作仅用于安装包的隔离检查。');
    const previous = this.store.execution(step.id);
    if (previous?.command && ['succeeded', 'denied', 'cancelled'].includes(previous.state)) return commandResult(previous);
    signal.throwIfAborted();
    const id = previous ? randomUUID() : step.id;
    step.id = id;
    this.store.saveModelRun(run);
    const record = await this.commands.start(previous ? {
      sessionId: run.sessionId, turnId: run.turnId, id, previousId: previous.id,
    } : { sessionId: run.sessionId, turnId: run.turnId, id, spec }, { attemptId: run.id, stepId: id, callId: step.call.id, signal });
    return commandResult(await this.commands.settled(record));
  }
}

function resultStatus(record: LocalExecution): ToolResult['status'] {
  switch (record.state) {
    case 'succeeded': case 'denied': case 'cancelled': case 'expired': case 'interrupted': return record.state;
    default: return 'failed';
  }
}
function fileResult(record: LocalExecution, output?: FileResponse['output']): ToolResult {
  return {
    status: resultStatus(record), code: record.results.find(({ code }) => code)?.code,
    message: record.events.at(-1)?.message,
    result: { output, targets: record.results, artifacts: record.artifacts.map(({ path, name }) => ({ path, name })) },
  };
}
function commandResult(record: LocalExecution): ToolResult {
  const process = record.command?.process;
  return {
    status: resultStatus(record), code: process?.end === 'exited' ? undefined : process?.end,
    message: record.events.at(-1)?.message,
    result: { process, targets: record.results },
  };
}

export type ModelCatalog = { webAvailable: boolean; skills: Skill[]; mcp: RemoteDiscovery };
