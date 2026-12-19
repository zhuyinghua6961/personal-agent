import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(root, '../frontend/user/dist');
const target = resolve(root, 'web-dist');

if (!existsSync(resolve(source, 'index.html'))) {
  throw new Error(`未找到用户端构建产物：${source}/index.html，请先构建 frontend/user。`);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
cpSync(source, target, { recursive: true });
console.log(`已同步用户端构建产物：${target}`);
