import { cpSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
for (const dir of ['setup', 'updates']) {
  const srcDir = resolve(root, 'src', dir);
  const distDir = resolve(root, 'dist', dir);
  mkdirSync(distDir, { recursive: true });
  cpSync(srcDir, distDir, { recursive: true });
}
