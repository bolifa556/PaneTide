import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: 'tests',
  testIgnore: '**/._*',
  testMatch: '**/*.spec.ts',
  workers: 2,
  timeout: 35000,
  expect: { timeout: 6500 },
  retries: 0,
  reporter: 'line',
  webServer: {
    command: 'vite preview --host 127.0.0.1 --port 1421 --strictPort',
    url: 'http://127.0.0.1:1421',
    reuseExistingServer: !process.env.CI,
  },
  use: {
    baseURL: 'http://127.0.0.1:1421',
    viewport: { width: 1280, height: 824 },
    screenshot: 'only-on-failure',
    colorScheme: 'dark',
  },
  projects: [
    { name: 'mac-webkit', use: { browserName: 'webkit' } },
    { name: 'chromium', use: { browserName: 'chromium' } },
  ],
})
