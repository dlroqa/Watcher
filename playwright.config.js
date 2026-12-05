import {defineConfig,devices} from '@playwright/test';
export default defineConfig({
  testDir:'./browser-tests',fullyParallel:false,workers:1,retries:0,
  use:{baseURL:'http://127.0.0.1:4179',trace:'retain-on-failure',screenshot:'only-on-failure',...(process.env.WATCHER_BROWSER_CHANNEL?{channel:process.env.WATCHER_BROWSER_CHANNEL}:{})},
  projects:[{name:'desktop',use:{...devices['Desktop Chrome']}},{name:'mobile',use:{...devices['iPhone 13'],browserName:'chromium'}}],
  webServer:{command:'node browser-tests/server.mjs',url:'http://127.0.0.1:4179/api/health',timeout:30000,reuseExistingServer:false},
});
