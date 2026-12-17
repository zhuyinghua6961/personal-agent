import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const { version: pdfVersion } = createRequire(import.meta.url)('pdfjs-dist/package.json');

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [viteStaticCopy({
      targets: ['cmaps', 'standard_fonts', 'wasm', 'iccs', 'LICENSE'].map((asset) =>
        ({ src: 'node_modules/pdfjs-dist/' + asset, dest: 'assets/pdfjs-' + pdfVersion, rename: { stripBase: 2 } })),
    }), {
      name: 'conversation-share-entry',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url?.split('?')[0] === '/s') req.url = req.url.replace(/^\/s/, '/share.html');
          next();
        });
      },
    }],
    worker: { format: 'es' },
    build: { rollupOptions: { input: { user: resolve('index.html'), share: resolve('share.html') } } },
    server: {
      port: 5181,
      strictPort: true,
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), resolve('..')] },
      proxy: {
        '^/download(?:[?]|$)': { target: env.USER_BACKEND_URL || 'http://127.0.0.1:3000', changeOrigin: false },
        '/v1': { target: env.USER_BACKEND_URL || 'http://127.0.0.1:3000', changeOrigin: false },
        '/admin/': { target: env.LOCAL_ADMIN_UI || 'http://127.0.0.1:16480', ws: true },
      },
    },
  };
});
