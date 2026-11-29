import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  outputDir: 'test-results',
  use: { ...(process.env.PLAYWRIGHT_CHROME_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHROME_CHANNEL } : {}), baseURL: 'http://127.0.0.1:18228' },
  webServer: {
    command: 'npm run preview -- --host 127.0.0.1 --port 18228 --strictPort',
    url: 'http://127.0.0.1:18228',
    reuseExistingServer: false,
  },
})
