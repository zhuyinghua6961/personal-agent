import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite';
import { resolve } from 'node:path';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [{
      name: 'conversation-share-entry',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url?.split('?')[0] === '/s') req.url = req.url.replace(/^\/s/, '/share.html');
          next();
        });
      },
    }],
    build: { rollupOptions: { input: { user: resolve('index.html'), share: resolve('share.html') } } },
    server: {
      port: 5181,
      strictPort: true,
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), resolve('..', 'workspace.css'), resolve('..', 'session-activity.ts')] },
      proxy: {
        '/v1': { target: env.USER_BACKEND_URL || 'http://127.0.0.1:3000', changeOrigin: false },
        '/admin/': { target: env.LOCAL_ADMIN_UI || 'http://127.0.0.1:16480', ws: true },
      },
    },
  };
});
