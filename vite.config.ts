import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const here = path.dirname(fileURLToPath(import.meta.url))
const appRoot = path.resolve(here, 'app/chronicle')

// Uncle Bone Logs serves the Chronicle app (app/chronicle) with our theme.
export default defineConfig({
  root: appRoot,
  define: {
    'import.meta.env.VITE_SERVER_NAME': JSON.stringify('forever'),
    'import.meta.env.CHRONICLE_PREVIEW_ADS': JSON.stringify(false),
    'import.meta.env.CHRONICLE_PREVIEW_ADS_DEMO': JSON.stringify(false),
  },
  plugins: [
    react({ babel: { plugins: [['babel-plugin-react-compiler']] } }),
    tailwindcss(),
  ],
  optimizeDeps: {
    include: ['fengari', 'fflate'],
  },
  resolve: {
    alias: {
      '@emyrk/chronicle-panel-sdk/v1': path.resolve(here, 'app/chronicle-panel-sdk/src/v1/index.ts'),
      '@emyrk/wow-tooltip-renderer': path.resolve(here, 'app/wow-tooltip-renderer/src/index.ts'),
      '@': path.resolve(appRoot, 'src'),
    },
  },
  build: {
    outDir: path.resolve(here, 'web-dist'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 6000,
    rollupOptions: {
      output: {
        // Rollup splits shared libraries into many tiny chunks. Group the big shared
        // libraries and icons so one page load makes far fewer requests.
        advancedChunks: {
          groups: [
            { name: 'icons', test: /node_modules[\\/]lucide-react[\\/]/ },
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler|react-router|react-router-dom)[\\/]/ },
            { name: 'vendor-ui', test: /node_modules[\\/](@radix-ui|@tanstack|@floating-ui|class-variance-authority|clsx|tailwind-merge|sonner)[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3003',
    },
  },
})
