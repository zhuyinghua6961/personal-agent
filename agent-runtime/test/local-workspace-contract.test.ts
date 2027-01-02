import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeApp } from '../src/app.js';
import { compileModelCatalog } from '../src/config.js';
import { streamRequest } from '../src/contracts.js';
import { providerOutputFormat } from '../src/model-output.js';
import { agentOutputSchema } from '../src/output-agent.js';
import type { OutboundPolicy } from '../src/outbound.js';

const promptHash = 'a'.repeat(64);

test('streamRequest accepts 20,000-rune local project instructions and extended agent decision instructions', () => {
  const parsed = streamRequest.safeParse({
    modelId: 'mock/chat',
    promptVersion: promptHash,
    projectInstructions: 'Project prefix.\n' + '指'.repeat(20_000),
    agentStep: {
      kind: 'decision',
      instructions: 'Decision rules.\n' + 'x'.repeat(12_000),
      maxOutputTokens: 512,
    },
    outputContract: {
      id: 'agent_decision',
      scope: 'main',
      localFiles: true,
      localCommands: true,
      projectCommands: true,
    },
    messages: [{ role: 'user', content: '列出工作区文件' }],
  });
  assert.equal(parsed.success, true);
});

test('/internal/v1/llm/intent accepts localWorkspace and injects local directory routing instructions', async () => {
  let capturedSystem = '';
  let capturedUser = '';
  const outbound: OutboundPolicy = {
    validateBaseUrl: (value) => new URL(value),
    fetchFor: () => async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}'));
      capturedSystem = payload.messages?.find((m: { role: string }) => m.role === 'system')?.content ?? '';
      capturedUser = payload.messages?.find((m: { role: string }) => m.role === 'user')?.content ?? '';
      return Response.json({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: '{"web":"none","attachment":false,"clarify":false,"needsLocalWorkspace":true,"links":[],"topic":"","evidenceQuery":"","tools":[],"vision":[],"questions":[]}',
          },
          finish_reason: 'stop',
        }],
      });
    },
  };

  const app = createRuntimeApp({
    serviceToken: 'test-token',
    yamlCatalog: compileModelCatalog({
      providers: [{
        id: 'mock',
        name: 'Mock',
        protocol: 'openai-compatible',
        baseUrl: 'https://mock.example.test/v1',
        apiKey: 'test-key',
        models: [{ id: 'chat', name: 'Chat', upstreamModel: 'chat', enabled: true, intentPriority: 1 }],
      }],
    }, outbound),
    outbound,
    resolvePrompts: async () => ({
      'intent.txt': 'Classify the user request.',
    }),
  });

  const response = await app.request('http://localhost/internal/v1/llm/intent', {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      modelId: 'mock/chat',
      promptVersion: promptHash,
      question: '这里面都有什么文件',
      hasAttachments: false,
      webAllowed: true,
      linkCandidates: [],
      date: '2026-12-24',
      localWorkspace: { bound: true, files: true, commands: false },
    }),
  });
  assert.equal(response.status, 200);
  assert.match(capturedSystem, /localWorkspace\.bound=true/);
  assert.match(capturedUser, /"localWorkspace":\{"bound":true,"files":true,"commands":false\}/);

  const pageResponse = await app.request('http://localhost/internal/v1/llm/intent', {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      modelId: 'mock/chat',
      promptVersion: promptHash,
      question: '帮我修一下这个页面报错',
      hasAttachments: true,
      webAllowed: true,
      linkCandidates: [],
      date: '2027-01-02',
      localWorkspace: { bound: true, files: true, commands: true, browserRead: true, browserPage: true },
    }),
  });
  assert.equal(pageResponse.status, 200);
  assert.match(capturedSystem, /explicitly attached the current desktop sidebar browser page/);
  assert.match(capturedUser, /"browserPage":true/);
});

test('agent_decision supports local_bash and mixed readonly local_batch only for main local mode without $ref leakage', () => {
  const fullSchema = agentOutputSchema({
    id: 'agent_decision',
    scope: 'main',
    localFiles: true,
    localCommands: true,
    localBashReadonly: true,
    localParallelRead: true,
  });

  // Valid single local_bash and mixed readonly local_batch.
  assert.equal(fullSchema.safeParse({
    kind: 'tool',
    tool: { name: 'local_bash', args: { command: 'git status --short && rg -n foo src', cwd: 'src', label: '检查并检索' } },
  }).success, true);
  assert.equal(fullSchema.safeParse({
    kind: 'local_batch',
    tools: [
      { name: 'local_bash', args: { command: 'git log -n 5 --oneline', cwd: '.' } },
      { name: 'local_read', args: { path: 'package.json' } },
      { name: 'local_list', args: { path: 'src' } },
      { name: 'local_search', args: { path: '.', query: 'harness' } },
    ],
  }).success, true);

  // Reject mutating tools inside local_batch, cwd escape, empty batch, and >6 items.
  assert.equal(fullSchema.safeParse({
    kind: 'local_batch',
    tools: [{ name: 'local_create', args: { path: 'x.txt', content: 'hi' } }],
  }).success, false);
  assert.equal(fullSchema.safeParse({
    kind: 'tool',
    tool: { name: 'local_bash', args: { command: 'ls', cwd: '../outside' } },
  }).success, false);
  assert.equal(fullSchema.safeParse({
    kind: 'tool',
    tool: { name: 'local_bash', args: { command: 'ls', cwd: '/etc' } },
  }).success, false);
  assert.equal(fullSchema.safeParse({ kind: 'local_batch', tools: [] }).success, false);
  assert.equal(fullSchema.safeParse({
    kind: 'local_batch',
    tools: Array.from({ length: 7 }, () => ({ name: 'local_read', args: { path: 'README.md' } })),
  }).success, false);

  // Child scope and non-local main scope must never accept local_bash or local_batch.
  const cloudMain = agentOutputSchema({ id: 'agent_decision', scope: 'main' });
  assert.equal(cloudMain.safeParse({
    kind: 'tool',
    tool: { name: 'local_bash', args: { command: 'ls' } },
  }).success, false);
  assert.equal(cloudMain.safeParse({
    kind: 'local_batch',
    tools: [{ name: 'local_read', args: { path: 'README.md' } }],
  }).success, false);

  assert.throws(() => agentOutputSchema({
    id: 'agent_decision',
    scope: 'child',
    localFiles: true,
    localParallelRead: true,
  }));
  assert.throws(() => agentOutputSchema({
    id: 'agent_decision',
    scope: 'main',
    localCommands: false,
    localBashReadonly: true,
  }));

  // Verify providerOutputFormat emits strict JSON schema with zero $ref or empty placeholder objects.
  const catalog = compileModelCatalog({
    providers: [{
      id: 'llmHost',
      name: 'Host',
      protocol: 'openai-responses',
      baseUrl: 'https://fixture.example/v1',
      apiKey: 'test-key',
      models: [{ id: 'deepseek-v4.1-flash', name: 'Flash', upstreamModel: 'deepseek-v4.1-flash', enabled: true }],
    }],
  }, { validateBaseUrl: (v) => new URL(v), fetchFor: () => fetch });
  const format = providerOutputFormat(catalog.get('llmHost/deepseek-v4.1-flash')!, { id: 'agent_decision', schema: fullSchema });
  assert.equal(format?.type, 'json_schema');
  const serialized = JSON.stringify(format);
  assert.equal(serialized.includes('$ref'), false);
  assert.equal(serialized.includes('$defs'), false);
  assert.equal(serialized.includes('"local_batch"'), true);
  assert.equal(serialized.includes('"local_bash"'), true);
});
