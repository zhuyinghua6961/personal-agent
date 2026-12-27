import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listWorkspaceDirectory, previewWorkspaceFile } from '../src/local-files';

test('listWorkspaceDirectory and previewWorkspaceFile enforce workspace boundaries and sort cleanly', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pa-ws-browse-'));
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, 'README.md'), '# 项目说明\nhello');
  writeFileSync(join(ws, 'src', 'index.ts'), 'export const ok = true;\n');
  writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET');
  symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape.txt'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const listing = await listWorkspaceDirectory(ws, '.');
  assert.equal(listing.path, '.');
  assert.equal(listing.truncated, false);
  assert.equal(listing.entries[0].name, 'src');
  assert.equal(listing.entries[0].kind, 'directory');
  assert.equal(listing.entries[0].path, 'src');
  assert.ok(listing.entries.some((e) => e.name === 'README.md' && e.kind === 'file'));

  const sub = await listWorkspaceDirectory(ws, 'src');
  assert.equal(sub.path, 'src');
  assert.equal(sub.entries.length, 1);
  assert.equal(sub.entries[0].path, 'src/index.ts');

  const preview = await previewWorkspaceFile(ws, 'README.md');
  assert.equal(preview.name, 'README.md');
  assert.equal(preview.mime, 'text/plain');
  assert.match(new TextDecoder().decode(preview.bytes), /项目说明/);

  await assert.rejects(() => listWorkspaceDirectory(ws, '../outside'), /OUTSIDE_WORKSPACE|仅可浏览/);
  await assert.rejects(() => previewWorkspaceFile(ws, 'escape.txt'), /OUTSIDE_WORKSPACE|仅可浏览/);
  await assert.rejects(() => previewWorkspaceFile(ws, '../outside/secret.txt'), /OUTSIDE_WORKSPACE|仅可浏览/);
});
