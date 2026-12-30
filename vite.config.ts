import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import pkg from './package.json'
export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  plugins: [react()],
  clearScreen: false,
  server: {
    strictPort: true,
    host: '127.0.0.1',
    port: 1420,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  test: { include: ['tests/**/*.test.ts'], exclude: ['**/._*'] },
  // Dynamically inserting the workspace stylesheet during sign-in can
  // momentarily collapse the WebKit login form. Only defer the JS bundle.
  build: { target: 'safari16', chunkSizeWarningLimit: 680, cssCodeSplit: false },
})
