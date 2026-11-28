import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { admin, user, mock } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const root = '/v1/admin/model-config';
const suffix = randomUUID().slice(0, 8);
const a = 'credential-a-' + suffix, b = 'credential-b-' + suffix;
const create = (id, path) => ({
  id, name: id, protocol: 'openai-compatible', baseUrl: mock + path,
  models: [{ id: 'mock-chat-v1', name: 'Mock', upstreamModel: 'mock-chat-v1', enabled: true }], enabled: true,
});
const clean = ({ hasApiKey, ...provider }) => provider;

try {
  clearLoginLimits(target);
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  const ordinary = await browser.newContext({ ignoreHTTPSErrors: true });
  await login(await owner.newPage(), target, 'owner', { entry: '/models', destination: '/models' });
  const userPage = await ordinary.newPage();
  await login(userPage, target, 'user');
  const call = async (path = '', method = 'GET', data, status = 200) => {
    await api(owner, admin, '/v1/session/activity', { method: 'POST', status: 204 });
    return (await api(owner, admin, root + path, { method, data, status })).json();
  };
  const baseline = await call();
  let { draft, activeVersionId } = baseline;
  const save = async (providers, credentials) => {
    draft = await call('/draft', 'PUT', { revision: draft.revision, providers: providers.map(clean), credentials });
    return draft;
  };
  const publish = async (status = 201) => {
    const data = await call('/publish', 'POST', { revision: draft.revision, reason: 'Credential regression',
      expectedActiveVersionId: activeVersionId }, status);
    if (status === 201) activeVersionId = data.versionId;
    return data;
  };
  const rollback = async (targetVersionId) => {
    const out = await call('/rollback', 'POST', { targetVersionId, reason: 'Credential rollback regression',
      expectedActiveVersionId: activeVersionId }, 201);
    activeVersionId = out.versionId;
  };
  const discover = (providerId, baseUrl, status = 200) =>
    call('/draft/discover', 'POST', { revision: draft.revision, providerId, baseUrl }, status);
  const assertKeys = () => {
    for (const id of [a, b]) assert.equal(draft.providers.find((p) => p.id === id).hasApiKey, true, id);
  };
  const edit = async (id, update) => save(draft.providers.map((p) => p.id === id ? { ...p, ...update } : p));
  const route = async (id, pathName) => {
    await api(ordinary, user, '/v1/session/activity', { method: 'POST', status: 204 });
    const output = await userPage.evaluate(async (modelId) => {
      const response = await fetch('/v1/chat/stream', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId, messages: [{ role: 'user', content: 'Credential isolation' }] }),
      });
      if (!response.ok) throw new Error(await response.text());
      const reader = response.body.getReader();
      try {
        const first = await reader.read();
        return new TextDecoder().decode(first.value);
      } finally {
        await reader.cancel();
      }
    }, id + '/mock-chat-v1');
    assert.match(output, new RegExp('Mock ' + pathName + ' / mock-chat-v1'));
  };
  try {
    await save([...draft.providers, create(a, '/a/v1'), create(b, '/paired-b/v1')], {
      [a]: 'local-mock-key', [b]: 'local-mock-key-b',
    });
    assertKeys();
    const first = (await publish()).versionId;
    await edit(a, { name: 'Display name only' });
    assertKeys();
    await edit(b, { models: [...draft.providers.find((p) => p.id === b).models,
      { id: 'extra', name: 'Extra', upstreamModel: 'mock-chat-v2', enabled: true }] });
    assertKeys();
    await edit(a, { enabled: false });
    assertKeys();
    await publish();
    await edit(a, { enabled: true });
    assertKeys();
    await edit(a, { baseUrl: mock + '/b/v1' });
    assertKeys();
    for (const id of [a, b]) {
      const { models } = await discover(id, draft.providers.find((p) => p.id === id).baseUrl);
      assert.ok(models.includes('mock-chat-v1'));
    }
    await publish();
    await Promise.all([route(a, 'B'), route(b, 'PAIRED-B')]);
    await rollback(first);
    await Promise.all([route(a, 'A'), route(b, 'PAIRED-B')]);

    const before = draft.providers;
    await edit(a, { baseUrl: 'https://another-origin.example.test/v1' });
    assert.equal(draft.providers.find((p) => p.id === a).hasApiKey, false);
    assert.equal((await discover(a, 'https://another-origin.example.test/v1', 400)).error.code, 'MODEL_CREDENTIAL_REQUIRED');
    assert.equal((await publish(400)).error.code, 'MODEL_CREDENTIAL_REQUIRED');
    const replacement = a + '-new';
    await save(before.map((p) => p.id === a ? { ...p, id: replacement } : p));
    assert.equal(draft.providers.find((p) => p.id === replacement).hasApiKey, false);
    assert.equal((await discover(replacement, mock + '/b/v1', 400)).error.code, 'MODEL_CREDENTIAL_REQUIRED');
    assert.equal((await publish(400)).error.code, 'MODEL_CREDENTIAL_REQUIRED');
    console.log('Passed two-provider key retention, discovery, publish, rollback and binding isolation');
  } finally {
    await rollback(baseline.activeVersionId);
    await save(baseline.draft.providers);
  }
} finally {
  await browser.close();
}
