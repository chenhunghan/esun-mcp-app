import { mergeConfig } from "vitest/config";
import base from "./vitest.config.js";

/** The pages in Chromium: `npm run test:browser`, the first time after `npx playwright install chromium`. */
const config = mergeConfig(base, { test: { testTimeout: 60_000, hookTimeout: 60_000 } });
config.test.include = ["test/browser/**/*.test.ts"];
config.test.exclude = [];
export default config;
