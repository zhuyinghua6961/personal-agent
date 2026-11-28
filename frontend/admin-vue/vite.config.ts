import vue from '@vitejs/plugin-vue';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [vue()],
    server: {
      host: '127.0.0.1',
      port: Number(env.ADMIN_VUE_PORT || 16480),
      strictPort: true,
      watch: { ignored: ['**/.local/**'] },
      proxy: { '/v1': env.ADMIN_BACKEND_URL || 'http://127.0.0.1:14300' },
    },
  };
});
