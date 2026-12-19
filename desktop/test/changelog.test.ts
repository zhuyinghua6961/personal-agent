import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  hasRelease,
  parseChangelog,
  resolveInstalledReleaseCode,
  validateChangelog,
} from '../src/changelog';

test('bundled assets/changelog.json passes schema validation and records current package version', () => {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8')) as {
    version: string;
    versionCode: number;
  };
  const raw = readFileSync(resolve(__dirname, '../../assets/changelog.json'), 'utf8');
  const changelog = parseChangelog(raw);
  assert.deepEqual(validateChangelog(changelog), []);
  assert.equal(hasRelease(changelog, pkg.version, pkg.versionCode), true);
  assert.equal(
    resolveInstalledReleaseCode(changelog.releases, pkg.version, pkg.versionCode),
    pkg.versionCode,
  );
});

test('validateChangelog catches descending order, duplicate names, invalid dates, and bad change types', () => {
  const errors = validateChangelog({
    releases: [
      {
        versionName: '0.2.0',
        versionCode: 2,
        date: '2026-12-20',
        title: 'v0.2.0',
        summary: '',
        changes: [{ type: 'added', text: 'new' }],
      },
      {
        versionName: '0.2.0',
        versionCode: 3,
        date: '2026/12/19',
        title: 'bad',
        summary: '',
        changes: [{ type: 'other' as 'added', text: '  ' }],
      },
    ],
  });
  assert.ok(errors.some((e) => e.includes('versionName 重复')));
  assert.ok(errors.some((e) => e.includes('降序')));
  assert.ok(errors.some((e) => e.includes('YYYY-MM-DD')));
  assert.ok(errors.some((e) => e.includes('不支持的 type')));
  assert.ok(errors.some((e) => e.includes('text 不能为空')));
});
