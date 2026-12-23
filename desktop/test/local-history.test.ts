import assert from 'node:assert/strict';
import test from 'node:test';
import { displayResult, redact, visibleArguments } from '../src/local-history';

test('tool history masks credential fields, HTTP credentials and complete or partial private key output', () => {
  const value = {
    apiKey: 'example-api',
    nested: [{ refresh_token: 'example-refresh', value: 'keep me' }],
    argv: ['--password', 'example-arg', 'public'],
    env: 'OPENAI_API_KEY=example-env',
    error: "password='example password' Bearer ghp_fixtureCredential123",
    url: 'https://someone:example-pass@example.org/?api_key=example-query&public=1',
    pem: '-----BEGIN PRIVATE KEY-----\nexample-key-data',
  };
  const args = visibleArguments(JSON.stringify(value));
  const result = displayResult(value);
  assert.deepEqual(JSON.parse(result.result!), JSON.parse(args));
  assert.doesNotMatch(result.result!, /example-api|example-refresh|example password|fixtureCredential|example-pass|example-query|example-key-data|example-arg|example-env/);
  assert.match(result.result!, /keep me/);
  assert.match(result.result!, /public=1/);
  assert.equal(redact('Authorization: Bearer example-credential\nnext line').split('\n')[1], 'next line');
  assert.equal(redact('Cookie: key=first; sid=second'), 'Cookie: [已脱敏]');
  const clipped = displayResult('token=example-fixture ' + 'a'.repeat(9500));
  assert.equal(clipped.resultTruncated, true);
  assert.equal(clipped.result?.length, 6000);
  assert.doesNotMatch(clipped.result!, /example-fixture/);
});
