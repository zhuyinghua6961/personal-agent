import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { databaseUrl, root } from './settings.mjs';

function run(workspace, bin, ...args) {
  const child = spawn(bin, args, {
    cwd: resolve(root, workspace), stdio: 'inherit', env: { ...process.env, TEST_DATABASE_URL: databaseUrl },
  });
  return new Promise((done, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) done();
      else reject(new Error(`${workspace}: ${bin} ${args.join(' ')} exited with ${code ?? signal}`));
    });
  });
}

const results = await Promise.allSettled([
  (async () => {
    await run('backend', 'npm', 'run', 'typecheck');
    await run('backend', 'npm', 'run', 'build');
    await run('backend', process.execPath, '--import', 'tsx', '--test', 'test/*.test.ts');
  })(),
  (async () => {
    await run('agent-runtime', 'npm', 'run', 'check');
    await run('agent-runtime', 'npm', 'run', 'build');
    await run('agent-runtime', 'npm', 'run', 'verify:local');
  })(),
  run('frontend/admin', 'npm', 'run', 'build'),
  run('frontend/user', 'npm', 'run', 'build'),
]);
for (const result of results) {
  if (result.status === 'rejected') {
    console.error(result.reason.message);
    process.exitCode = 1;
  }
}
