import { z } from 'zod';
import { basicToolBranches, outputText as validText } from './output-tools.js';

const agentMaxReportFields = 32;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const modelIdPattern = /^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/;

const reportFieldTypes = ['string', 'boolean', 'number', 'array', 'object'] as const;
type ReportFieldType = (typeof reportFieldTypes)[number];

function textOrEmpty(max: number) {
  return z.string().max(max).refine((value) => value.length === 0 || (value.trim().length > 0 && !value.includes('\0')));
}

const uuid = z.string().regex(uuidPattern);
const version = z.number().int().min(1).max(2_147_483_647);
const reportFieldName = validText(128);
const reportFieldType = z.enum(reportFieldTypes);
const jsonObject = z.record(z.string(), z.unknown());
const jsonValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.unknown()),
  jsonObject,
]);

const taskRef = z.strictObject({ taskId: uuid, version });

const privateSearchText = /https?:\/\/|www\.|[^\s@]+@[^\s@]+|\b[0-9]{3}[-‐‑–][0-9]{4}\b|\b[0-9]{3}[-‐‑– ][0-9]{3}[-‐‑– ][0-9]{4}\b|\b[0-9]{7,}\b|(?:密码|令牌|api\s*key|password|secret|bearer)\s*[:：=]|\bsk-[a-z0-9_-]{8,}/i;

const visionInspectArgs = z.strictObject({
  fileId: uuid,
  page: z.number().int().min(0),
  mode: z.enum(['inspect', 'chart']),
  focus: textOrEmpty(1800).optional(),
});
const webSearchArgs = z.strictObject({
  query: z.string().max(1024).refine((value) => {
    const normalized = value.trim().split(/\s+/).filter(Boolean).join(' ');
    return normalized.length > 0 && [...normalized].length <= 128 && !/\p{Cc}/u.test(value) &&
      !privateSearchText.test(normalized);
  }),
});
const webFetchArgs = z.union([
  z.strictObject({ linkId: z.string().regex(/^[0-9a-f]{32}$/) }),
  z.strictObject({ searchCallId: uuid, result: z.number().int().min(1).max(10) }),
]);

const builtinTool = z.discriminatedUnion('name', [
  ...basicToolBranches,
  z.strictObject({ name: z.literal('vision_inspect'), args: visionInspectArgs }),
  z.strictObject({ name: z.literal('web_search'), args: webSearchArgs }),
  z.strictObject({ name: z.literal('web_fetch'), args: webFetchArgs }),
]);

const builtinSkillId = [
  'document-summary', 'material-comparison', 'research-brief', 'generate-file', 'table-transform', 'create-skill',
] as const;

const skillRequest = z.strictObject({
  id: z.union([uuid, z.enum(builtinSkillId)]),
  format: z.enum(['markdown', 'docx', 'pdf', 'xlsx']).optional(),
  focus: textOrEmpty(4096).optional(),
  attachmentIds: z.array(uuid).max(20).optional(),
}).superRefine((skill, ctx) => {
  const focused = Boolean(skill.focus);
  const attached = (skill.attachmentIds?.length ?? 0) > 0;
  if (skill.id === 'generate-file') {
    if (skill.format === undefined) ctx.addIssue({ code: 'custom', message: 'generate-file requires format' });
    if (focused || attached) ctx.addIssue({ code: 'custom', message: 'generate-file cannot include focus or attachments' });
  } else if (skill.id === 'table-transform' || skill.id === 'create-skill') {
    if (skill.format !== undefined) ctx.addIssue({ code: 'custom', message: 'review skills cannot include format' });
    if (skill.id === 'create-skill' && attached) ctx.addIssue({ code: 'custom', message: 'create-skill cannot include attachments' });
  } else if (skill.format !== undefined || focused || attached) {
    ctx.addIssue({ code: 'custom', message: 'inline skills only accept an id' });
  }
});

const taskSpec = z.strictObject({
  goal: validText(16384),
  reportFormat: validText(8192),
  modelId: z.string().regex(modelIdPattern).optional(),
  reportKind: z.enum(['text', 'markdown', 'json']).optional(),
  attachmentIds: z.array(uuid).max(20).optional(),
  reportFields: z.array(reportFieldName).max(agentMaxReportFields).optional(),
  reportFieldTypes: z.record(reportFieldName, reportFieldType).optional(),
  requireSources: z.boolean().optional(),
  input: jsonValue.optional(),
}).superRefine((spec, ctx) => {
  if (spec.reportKind === 'json') {
    if (!spec.reportFields || spec.reportFields.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'json reports require reportFields' });
      return;
    }
    if (new Set(spec.reportFields).size !== spec.reportFields.length) {
      ctx.addIssue({ code: 'custom', message: 'reportFields must be distinct' });
    }
    for (const name of Object.keys(spec.reportFieldTypes ?? {})) {
      if (!spec.reportFields.includes(name)) {
        ctx.addIssue({ code: 'custom', message: 'reportFieldTypes only allows reportFields keys' });
        break;
      }
    }
  } else if ((spec.reportFields?.length ?? 0) > 0 || Object.keys(spec.reportFieldTypes ?? {}).length > 0) {
    ctx.addIssue({ code: 'custom', message: 'only json reports accept fields' });
  }
});

const createAction = z.strictObject({ kind: z.literal('create'), spec: taskSpec });
const wakeAction = z.strictObject({ kind: z.literal('wake'), sessionId: uuid, spec: taskSpec });
const updateAction = z.strictObject({ kind: z.literal('update'), taskId: uuid, version, spec: taskSpec });
const hintAction = z.strictObject({ kind: z.literal('hint'), taskId: uuid, version, hint: validText(4096) });
const retryAction = z.strictObject({ kind: z.literal('retry'), taskId: uuid, version });
const interruptAction = z.strictObject({ kind: z.literal('interrupt'), taskId: uuid, version });
const statusAction = z.strictObject({ kind: z.literal('status'), tasks: z.array(taskRef).min(1).max(32) });
const waitAnyAction = z.strictObject({ kind: z.literal('wait_any'), tasks: z.array(taskRef).min(1).max(32) });
const waitAllAction = z.strictObject({ kind: z.literal('wait_all'), tasks: z.array(taskRef).min(1).max(32) });
const finalizeAction = z.strictObject({
  kind: z.literal('finalize'),
  tasks: z.array(taskRef).max(32).optional(),
  artifactId: uuid.optional(),
  skillCallId: uuid.optional(),
}).superRefine((action, ctx) => {
  if (action.artifactId !== undefined && action.skillCallId !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'finalize cannot adopt an artifact and skill review together' });
  }
});
const toolAction = z.strictObject({ kind: z.literal('tool'), tool: builtinTool });
const localPath = validText(4096);
const localFileTool = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal(['local_list', 'local_read']), args: z.strictObject({ path: localPath }) }),
  z.strictObject({ name: z.literal('local_search'), args: z.strictObject({ path: localPath, query: validText(256) }) }),
  ...(['local_create', 'local_overwrite'] as const).map(name => z.strictObject({
    name: z.literal(name), args: z.strictObject({ path: localPath, content: z.string().max(16000) }),
  })),
  z.strictObject({ name: z.literal('local_modify'), args: z.strictObject({
    path: localPath, find: validText(16000), content: z.string().max(16000),
  }) }),
  z.strictObject({ name: z.literal('local_delete'), args: z.strictObject({
    paths: z.array(localPath).min(1).max(20), recursive: z.boolean().optional(),
  }) }),
]);
function localCommandTool(projectCommands: boolean, dateCommand: boolean) {
  const common = {
    input: validText(4096),
    save: z.strictObject({ kind: z.enum(['create', 'overwrite']), path: localPath }).optional(),
    deletePath: localPath.optional(),
  };
  const native = z.strictObject({
    ...common,
    tool: z.enum(['read', 'count', 'uppercase', 'match', 'wait', 'git_status', 'git_diff', 'rg']),
    query: validText(256).optional(),
  });
  const project = z.strictObject({ ...common, tool: z.enum(['npm_test', 'npm_build', 'npm_script', 'node_script', 'mcp_list']) });
  const localMCP = z.strictObject({
    ...common, tool: z.literal('mcp_call'),
    mcp: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/), arguments: jsonObject }),
  });
  const date = z.strictObject({ tool: z.literal('date'), input: z.literal('.') });
  const commands = [native, ...(projectCommands ? [project, localMCP] : []), ...(dateCommand ? [date] : [])];
  return z.strictObject({ name: z.literal('local_command'), args: commands.length === 1 ? native : z.union(commands) });
}
function localRelativeCwd() {
  return validText(4096).refine((value) => {
    if (value === '.') return true;
    if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false;
    return !value.split(/[\\/]/).some((part) => part === '..');
  });
}
function createLocalBashTool() {
  return z.strictObject({
    name: z.literal('local_bash'),
    args: z.strictObject({
      command: validText(4096),
      cwd: localRelativeCwd().optional(),
      label: validText(120).optional(),
    }),
  });
}
function createLocalBatchAction(localFiles: boolean, localBashReadonly: boolean) {
  const branches = [
    ...(localFiles ? [
      z.strictObject({ name: z.literal('local_list'), args: z.strictObject({ path: validText(4096) }) }),
      z.strictObject({ name: z.literal('local_read'), args: z.strictObject({ path: validText(4096) }) }),
      z.strictObject({ name: z.literal('local_search'), args: z.strictObject({ path: validText(4096), query: validText(256) }) }),
    ] : []),
    ...(localBashReadonly ? [createLocalBashTool()] : []),
  ];
  const item = branches.length === 1
    ? branches[0]
    : z.discriminatedUnion('name', branches as [typeof branches[0], typeof branches[0], ...typeof branches]);
  return z.strictObject({
    kind: z.literal('local_batch'),
    tools: z.array(item).min(1).max(6),
  });
}
const skillAction = z.strictObject({ kind: z.literal('skill'), skill: skillRequest });
const reportAction = z.strictObject({ kind: z.literal('report') });

function mcpAction(names: string[]) {
  const name = names.length === 1 ? z.literal(names[0]) : z.enum(names as [string, ...string[]]);
  return z.strictObject({ kind: z.literal('mcp'), tool: z.strictObject({ name, args: jsonObject }) });
}

// The main and child scopes mirror agentDecisionRun.allowedAgentAction. MCP is
// exposed only by the authorized catalog names; its arguments remain validated
// against the Go MCP schema and secret checks.
function decisionOutput(scope: 'main' | 'child', mcpTools: string[], localFiles = false, localCommands = false,
  projectCommands = false, dateCommand = false, localBrowserRead = false,
  localBashReadonly = false, localParallelRead = false): z.ZodType {
  const mcp = mcpTools.length > 0 ? mcpAction(mcpTools) : undefined;
  if (scope === 'child') {
    return mcp
      ? z.discriminatedUnion('kind', [toolAction, mcp, skillAction, reportAction])
      : z.discriminatedUnion('kind', [toolAction, skillAction, reportAction]);
  }
  const bashReadonly = localCommands && localBashReadonly;
  const parallelRead = localParallelRead && (localFiles || bashReadonly);
  const browser = z.strictObject({ name: z.literal('local_browser_read'), args: webFetchArgs });
  const tools = [builtinTool, ...(localFiles ? [localFileTool] : []),
    ...(localCommands ? [localCommandTool(projectCommands, dateCommand)] : []),
    ...(bashReadonly ? [createLocalBashTool()] : []),
    ...(localBrowserRead ? [browser] : [])] as const;
  const mainTool = localFiles || localCommands || localBrowserRead ? z.strictObject({ kind: z.literal('tool'), tool: z.union(tools) }) : toolAction;
  const batch = parallelRead ? [createLocalBatchAction(localFiles, bashReadonly)] : [];
  const actions = [createAction, wakeAction, updateAction, hintAction, retryAction, interruptAction,
    statusAction, waitAnyAction, waitAllAction, finalizeAction, mainTool, ...batch, ...(mcp ? [mcp] : []), skillAction] as const;
  return z.discriminatedUnion('kind', actions);
}

export const agentOutputRequest = z.discriminatedUnion('id', [
  z.strictObject({
    id: z.literal('agent_decision'),
    scope: z.enum(['main', 'child']).optional(),
    localFiles: z.boolean().optional(),
    localCommands: z.boolean().optional(),
    projectCommands: z.boolean().optional(),
    dateCommand: z.boolean().optional(),
    localBrowserRead: z.boolean().optional(),
    localBashReadonly: z.boolean().optional(),
    localParallelRead: z.boolean().optional(),
    mcpTools: z.array(validText(64)).max(12).refine((names) => new Set(names).size === names.length).optional(),
  }),
  z.strictObject({
    id: z.literal('agent_report'),
    reportKind: z.enum(['text', 'markdown', 'json']).optional(),
    reportFields: z.array(reportFieldName).max(agentMaxReportFields).optional(),
    reportFieldTypes: z.record(reportFieldName, reportFieldType).optional(),
    requireSources: z.boolean().optional(),
  }),
  z.strictObject({ id: z.literal('answer_recovery') }),
]).superRefine((request, ctx) => {
  if (request.id === 'agent_decision') {
    const scope = request.scope ?? 'main';
    if (scope === 'child' && (request.localFiles || request.localCommands || request.localBrowserRead || request.localBashReadonly || request.localParallelRead)) {
      ctx.addIssue({ code: 'custom', message: 'local workspace tools are main-scope only' });
    }
    if (request.localBashReadonly && !request.localCommands) {
      ctx.addIssue({ code: 'custom', message: 'localBashReadonly requires localCommands' });
    }
    if (request.localParallelRead && !request.localFiles && !request.localBashReadonly) {
      ctx.addIssue({ code: 'custom', message: 'localParallelRead requires localFiles or localBashReadonly' });
    }
    return;
  }
  if (request.id !== 'agent_report') return;
  if (request.reportKind === 'json') {
    if (!request.reportFields || request.reportFields.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'json reports require reportFields' });
      return;
    }
    if (new Set(request.reportFields).size !== request.reportFields.length) {
      ctx.addIssue({ code: 'custom', message: 'reportFields must be distinct' });
    }
    for (const name of Object.keys(request.reportFieldTypes ?? {})) {
      if (!request.reportFields.includes(name)) {
        ctx.addIssue({ code: 'custom', message: 'reportFieldTypes only allows reportFields keys' });
        break;
      }
    }
  } else if ((request.reportFields?.length ?? 0) > 0 || Object.keys(request.reportFieldTypes ?? {}).length > 0) {
    ctx.addIssue({ code: 'custom', message: 'only json reports accept fields' });
  }
});

function reportFieldSchema(kind: ReportFieldType | undefined): z.ZodType {
  switch (kind) {
    case 'string':
      return z.string();
    case 'boolean':
      return z.boolean();
    case 'number':
      return z.number();
    case 'array':
      return z.array(z.unknown());
    case 'object':
      return jsonObject;
    default:
      return jsonValue;
  }
}

function reportOutput(reportKind: 'text' | 'markdown' | 'json', fields: string[], fieldTypes: Record<string, ReportFieldType>,
  requireSources: boolean): z.ZodType {
  const report = reportKind === 'json'
    ? z.strictObject(Object.fromEntries(fields.map((field) => [field, reportFieldSchema(fieldTypes[field])])))
    : validText(128 << 10);
  return z.strictObject({
    reportVersion: z.literal(1),
    report,
    sourceCallIds: z.array(uuid).max(16)
      .refine((ids) => new Set(ids).size === ids.length)
      .refine((ids) => !requireSources || ids.length > 0),
    unresolved: z.array(validText(512)).max(16),
  });
}

export function agentOutputSchema(request: z.infer<typeof agentOutputRequest>): z.ZodType {
  const parsed = agentOutputRequest.parse(request);
  switch (parsed.id) {
    case 'agent_decision':
      return decisionOutput(parsed.scope ?? 'main', parsed.mcpTools ?? [], parsed.localFiles, parsed.localCommands, parsed.projectCommands, parsed.dateCommand, parsed.localBrowserRead, parsed.localBashReadonly, parsed.localParallelRead);
    case 'answer_recovery':
      return z.strictObject({ kind: z.enum(['keep', 'regenerate']) });
    case 'agent_report':
      return reportOutput(parsed.reportKind ?? 'text', parsed.reportFields ?? [], parsed.reportFieldTypes ?? {},
        parsed.requireSources ?? false);
  }
}
