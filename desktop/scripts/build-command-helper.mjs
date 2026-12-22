import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (process.platform === 'darwin') {
  const desktop = fileURLToPath(new URL('../', import.meta.url));
  mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
  execFileSync('xcrun', ['clang', '-Wall', '-Wextra', '-Werror', '-O2',
    '-arch', 'arm64', '-arch', 'x86_64', '-o', 'dist/local-command-helper', 'native/local-command.c'],
  { cwd: desktop, stdio: 'inherit' });
}
