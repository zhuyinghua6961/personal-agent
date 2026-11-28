import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    server: {
      port: 5181,
      strictPort: true,
      proxy: { '/v1': env.USER_BACKEND_URL || 'http://127.0.0.1:3000' },
    },
  };
});
