import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { LocalCommands } from '../src/local-commands';
import { LocalExecutions } from '../src/local-execution';
import { LocalModels } from '../src/local-model';
import { LocalStore } from '../src/local-store';

function events(frames: [string, object][]) {
  return new Response(frames.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function until<T>(read: () => T | undefined) {
  for (let i = 0; i < 300; i++) {
    const value = read();
    if (value !== undefined) return value;
    await delay(5);
  }
  assert.fail('Expected the local operation to advance');
}

test('model tools share the original scope, resume from file outcomes, and preserve completed writes', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-model-')));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const source = join(root, 'source.txt');
  const denied = join(root, 'denied.txt');
  writeFileSync(source, 'recorded evidence');
  writeFileSync(join(workspace, 'summary.txt'), 'old');
  const store = new LocalStore(join(root, 'workspace.sqlite'));
  const files = new LocalExecutions(store, () => {});
  const commands = new LocalCommands(store, files, {
    unavailable: async () => 'unsupported',
    run: async () => assert.fail('Unavailable command ran'),
  }, () => {});
  const sessionId = randomUUID(), projectId = randomUUID(), turnId = randomUUID();
  store.update({ type: 'create-project', id: projectId, name: 'Test', instructions: 'Use evidence.' });
  store.setWorkspace(projectId, workspace);
  store.update({ type: 'create-session', id: sessionId, projectId, title: 'Test' });
  const scope = { sessionId, turnId };
  const progress: string[] = [];
  let modelCalls = 0;
  const model = new LocalModels(store, files, commands, async (request) => {
    const route = new URL(request.url).pathname;
    if (route === '/v1/desktop/capabilities') return Response.json({ accountId: 'user', webAvailable: false });
    if (route === '/v1/skills') return Response.json({ skills: [] });
    if (route === '/v1/mcp/connections') return Response.json({ available: false, items: [] });
    const body = await request.json();
    assert.equal(body.sessionId, sessionId);
    assert.equal(body.turnId, turnId);
    assert.match(body.tools.instructions, /Use evidence/);
    modelCalls++;
    if (modelCalls === 1) return events([['done', { calls: [
      { id: 'read', name: 'read_file', arguments: JSON.stringify({ path: source }) },
      { id: 'write', name: 'overwrite_file', arguments: JSON.stringify({ path: 'summary.txt', content: 'verified' }) },
      { id: 'deny', name: 'create_file', arguments: JSON.stringify({ path: denied, content: 'no' }) },
      { id: 'cmd', name: 'run_command', arguments: JSON.stringify({ tool: 'count', input: 'summary.txt' }) },
    ] }]]);
    const results = body.tools.rounds[0].results.map((result: string) => JSON.parse(result));
    assert.equal(results[0].result.output.text, 'recorded evidence');
    assert.equal(results[1].status, 'succeeded');
    assert.equal(results[2].status, 'denied');
    assert.equal(results[3].code, 'PLATFORM_UNAVAILABLE');
    if (modelCalls === 2) return events([['delta', { text: 'Interrupted' }]]);
    return events([['delta', { text: 'Actual result' }], ['done', { usage: { inputTokens: 5 } }]]);
  }, () => {}, ({ text }) => progress.push(text));
  t.after(async () => {
    await model.shutdown();
    await commands.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const id = randomUUID();
  const invocation = { ...scope, id, modelId: 'fixture/chat', content: 'Read and write.' };
  model.start(invocation, 'https://example.test');
  model.start(invocation, 'https://example.test');
  const approval = await until(() => store.executions(sessionId).find(({ state }) => state === 'pending'));
  await files.decide({ ...scope, id: approval.id, decision: 'deny' });
  await until(() => store.modelRun(id)?.status === 'failed' ? true : undefined);
  const calls = store.executions(sessionId);
  const fileRead = calls.find(({ results }) => results.some(({ effect }) => effect === 'read'))!;
  const wrapper = calls.find(({ call }) => call?.executionId === fileRead.id)!;
  assert.equal(fileRead.modelCallId, 'read');
  assert.equal(wrapper.events[0].state, 'started');
  assert.equal(wrapper.events.some(({ state }) => state === 'running'), false);
  const artifact = join(workspace, 'summary.txt');
  const inode = statSync(artifact).ino;
  assert.equal(readFileSync(artifact, 'utf8'), 'verified');
  assert.throws(() => statSync(denied), { code: 'ENOENT' });
  const retry = randomUUID();
  model.start({ ...scope, id: retry, previousId: id, modelId: 'fixture/chat' }, 'https://example.test');
  await until(() => store.modelRun(retry)?.status === 'succeeded' ? true : undefined);
  assert.equal(statSync(artifact).ino, inode);
  assert.deepEqual(store.view().turns[0].messages.map(({ content }) => content), ['Read and write.', 'Actual result']);
  assert.equal(modelCalls, 3);
  assert.ok(progress.includes('Interrupted') && progress.includes('Actual result'));
});

test('cancelling during a model approval expires the file operation and prevents later dispatch', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-model-cancel-')));
  const store = new LocalStore(join(root, 'workspace.sqlite'));
  const files = new LocalExecutions(store, () => {});
  const commands = new LocalCommands(store, files, {
    unavailable: async () => 'unsupported', run: async () => assert.fail('Command ran'),
  }, () => {});
  const sessionId = randomUUID(), projectId = randomUUID(), turnId = randomUUID(), id = randomUUID();
  store.update({ type: 'create-project', id: projectId, name: 'Test', instructions: '' });
  store.update({ type: 'create-session', id: sessionId, projectId, title: 'Test' });
  const model = new LocalModels(store, files, commands, async (request) => {
    switch (new URL(request.url).pathname) {
      case '/v1/desktop/capabilities': return Response.json({ accountId: 'user' });
      case '/v1/skills': return Response.json({ skills: [] });
      case '/v1/mcp/connections': return Response.json({ available: false, items: [] });
      default: return events([['done', { calls: ['first', 'second'].map((name) => ({
        id: name, name: 'create_file', arguments: JSON.stringify({ path: join(root, name), content: name }),
      })) }]]);
    }
  }, () => {}, () => {});
  t.after(async () => {
    await model.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const scope = { sessionId, turnId };
  model.start({ ...scope, id, modelId: 'fixture/chat', content: 'Write files.' }, 'https://example.test');
  const approval = await until(() => store.executions(sessionId).find(({ state }) => state === 'pending'));
  files.cancelTurn(scope);
  model.invalidateInactive();
  await until(() => store.modelRun(id)?.status === 'cancelled' ? true : undefined);
  const late = await files.decide({ ...scope, id: approval.id, decision: 'allow' });
  assert.equal(late.execution.state, 'expired');
  assert.throws(() => statSync(join(root, 'first')), { code: 'ENOENT' });
  assert.throws(() => statSync(join(root, 'second')), { code: 'ENOENT' });
  assert.equal(store.executions(sessionId).some(({ call }) => call?.id === 'second'), false);
});
