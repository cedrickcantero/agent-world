import { defineConfig } from 'vite';
export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      '/ws': { target: 'ws://127.0.0.1:4310', ws: true },
      // Keeps the control-token request same-origin for the browser (so it is not a CORS request)
      // while the server still receives the dev origin it trusts in dev.
      '/control-token': { target: 'http://127.0.0.1:4310' },
    },
  },
  build: { outDir: 'dist' },
});
