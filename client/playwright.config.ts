import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'e2e',
  timeout: 30000,
  use: { baseURL: 'http://localhost:5173', viewport: { width: 1280, height: 800 } },
  webServer: [
    { command: 'npx tsx e2e/fixtureServer.ts', port: 4310, reuseExistingServer: false },
    { command: 'npx vite --port 5173', port: 5173, reuseExistingServer: false },
  ],
});
