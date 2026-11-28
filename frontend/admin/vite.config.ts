import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    server: {
      port: 5180,
      strictPort: true,
      proxy: { '/v1': env.ADMIN_BACKEND_URL || 'http://127.0.0.1:3000' },
    },
  };
});
