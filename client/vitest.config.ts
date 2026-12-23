import { configDefaults, defineConfig } from 'vitest/config';

// test/live talks to public endpoints and test networks, so it runs only when asked (`pnpm test:live`).
export default defineConfig({
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    exclude: process.env.RUN_LIVE
      ? configDefaults.exclude
      : [...configDefaults.exclude, 'test/live/**'],
  },
});
