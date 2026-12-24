import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// 管理界面会被挂在反代子路径下（例如 /ops/），资源一律用相对路径，
// 否则构建产物里的 /assets/... 会绕过子路径导致白屏。
export default defineConfig({
  base: './',
  plugins: [vue()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:7100',
      '/downloads': 'http://127.0.0.1:7100',
      '/mcp': 'http://127.0.0.1:7100',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
