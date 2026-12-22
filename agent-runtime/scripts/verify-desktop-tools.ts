import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRuntimeApp } from '../src/app.js';
import { compileModelCatalog } from '../src/config.js';
import { createOutboundPolicy } from '../src/outbound.js';
import type { DesktopTools } from '../src/contracts.js';

const requests: Record<string, any>[] = [];
const server = createServer(async (req, res) => {
  const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
  requests.push(request);
  const responses = req.url?.endsWith('/responses');
  const followUp = responses ? request.input.at(-1)?.type === 'function_call_output' : request.messages.at(-1)?.role === 'tool';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (data: object) => res.write('data: ' + JSON.stringify(data) + '\n\n');
  if (responses) {
    if (followUp) send({ type: 'response.output_text.delta', delta: 'Read the file.' });
    send({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 15, output_tokens: 4 },
      output: followUp ? [] : [{ type: 'function_call', id: 'fc_id', call_id: 'call_read', name: 'read_file', arguments: '{"path":"notes.txt"}' }] } });
  } else {
    const base = { id: 'test', model: 'test', created: 0 };
    const delta = (delta: object, finish_reason: string | null = null) => send({ ...base, choices: [{ index: 0, delta, finish_reason }] });
    if (followUp) delta({ content: 'Read the file.' });
    else {
      delta({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_read', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] });
      delta({ tool_calls: [{ index: 0, function: { arguments: '"notes.txt"}' } }] });
    }
    if (request.messages.at(-1)?.content === 'disconnect') return res.end();
    delta({}, followUp ? 'stop' : 'tool_calls');
    send({ ...base, choices: [], usage: { prompt_tokens: 15, completion_tokens: 4 } });
    res.write('data: [DONE]\n\n');
  }
  res.end();
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
const outbound = createOutboundPolicy([baseUrl]);
const token = 'desktop-fixture-runtime';
const yamlCatalog = compileModelCatalog({ providers: [
  { id: 'chat', name: 'Chat', protocol: 'openai-compatible', baseUrl, apiKey: 'test',
    models: [{ id: 'test', name: 'Test', enabled: true, upstreamModel: 'test' }] },
  { id: 'responses', name: 'Responses', protocol: 'openai-responses', baseUrl, apiKey: 'test',
    models: [{ id: 'test', name: 'Test', enabled: true, upstreamModel: 'test' }] },
] }, outbound);
const app = createRuntimeApp({ serviceToken: token, yamlCatalog, outbound });
const definitions: DesktopTools['definitions'] = [{
  name: 'read_file', description: 'Read text',
  schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}];
const step = (provider: string, rounds: DesktopTools['rounds'], input = 'Read notes') => app.request('/internal/v1/llm/stream', {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify({ modelId: provider + '/test', messages: [{ role: 'user', content: input }],
    desktopTools: { instructions: 'Local project', definitions, rounds } }),
});
function terminal(stream: string) {
  const payload = /^event: done\ndata: (.*)$/mu.exec(stream)?.[1];
  assert.ok(payload, stream);
  return JSON.parse(payload);
}
try {
  for (const provider of ['chat', 'responses']) {
    const first = await step(provider, []);
    assert.equal(first.status, 200);
    const { calls, usage } = terminal(await first.text());
    assert.deepEqual(calls, [{ id: 'call_read', name: 'read_file', arguments: '{"path":"notes.txt"}' }]);
    assert.equal(usage.inputTokens, 15);
    const second = await step(provider, [{ text: '', calls, results: ['actual text'] }]);
    const answer = await second.text();
    assert.match(answer, /Read the file\./);
    assert.equal(terminal(answer).calls, undefined);
    const submitted = requests.at(-1)!;
    if (provider === 'responses') {
      assert.deepEqual(submitted.input.at(-1), { type: 'function_call_output', call_id: 'call_read', output: 'actual text' });
    } else {
      assert.deepEqual(submitted.messages.at(-1), { role: 'tool', tool_call_id: 'call_read', content: 'actual text' });
    }
    console.log('PASS desktop function-call round trip via ' + provider);
  }
  const interrupted = await (await step('chat', [], 'disconnect')).text();
  assert.match(interrupted, /event: error/);
  assert.doesNotMatch(interrupted, /event: done/);
  console.log('PASS incomplete tool stream has no dispatchable terminal');
} finally {
  server.closeAllConnections();
  server.close();
}
