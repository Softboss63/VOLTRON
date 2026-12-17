import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  publicDir: 'public',
  server: {
    host: '127.0.0.1', port: 4173,
    // Preserve the browser's Host so Express can validate same-origin writes.
    proxy: { '/api': { target: 'http://127.0.0.1:4000', changeOrigin: false } },
    fs: { strict: true, deny: ['.env', '.env.*', '**/.git/**', '**/server/**', '**/.npmrc', '*.{key,pem,p12,sql,log}'] },
  },
  build: { outDir: 'dist' }
});
