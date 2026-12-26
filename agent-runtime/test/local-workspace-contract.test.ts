import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeApp } from '../src/app.js';
import { compileModelCatalog } from '../src/config.js';
import { streamRequest } from '../src/contracts.js';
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
});
