import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

export default defineConfig({
  ...base,
  testMatch: 'gallery-widget.spec.ts',
  projects: [
    ...(base.projects ?? []),
    { name: 'firefox', use: devices['Desktop Firefox'] },
  ],
});
