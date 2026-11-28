import vue from '@vitejs/plugin-vue';
import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite';
import { resolve } from 'node:path';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    base: '/admin/',
    plugins: [vue()],
    server: {
      host: '127.0.0.1',
      port: Number(env.ADMIN_VUE_PORT || 16480),
      strictPort: true,
      watch: { ignored: ['**/.local/**'] },
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), resolve('..', 'workspace.css'), resolve('..', 'session-activity.ts')] },
      proxy: { '/v1': { target: env.ADMIN_BACKEND_URL || 'http://127.0.0.1:14300', changeOrigin: false } },
    },
  };
});
