import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev server proxies /api to the fetcher's dashboard server so the frontend
// can call its JSON endpoints without CORS during development. Start the backend
// with `npm run ui` (it listens on 127.0.0.1:8787) or use the root `npm run dev`.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
});
