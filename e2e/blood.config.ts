import { defineConfig } from '@playwright/test';
import base from './playwright.config';

// Opt in after building the examples. The regular suite needs no Blood compiler.
export default defineConfig({
  ...base,
  testDir: './blood',
});
