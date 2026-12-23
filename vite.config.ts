import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        secure: false,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (/[/\\]node_modules[/\\](react|react-dom|scheduler)[/\\]/.test(id)) {
              return 'vendor-react';
            }
            if (/[/\\]node_modules[/\\](@firebase|firebase)[/\\]/.test(id)) {
              return 'vendor-firebase';
            }
            if (/[/\\]node_modules[/\\]lucide-react[/\\]/.test(id)) {
              return 'vendor-lucide';
            }
            if (/[/\\]node_modules[/\\]xlsx[/\\]/.test(id)) {
              return 'vendor-xlsx';
            }
          }
        },
      },
    },
  },
});
