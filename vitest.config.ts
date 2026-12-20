import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '**/.worktrees/**', '**/runs/**'],
    ...(process.platform === 'win32' ? { maxWorkers: 2 } : {}),
    testTimeout: 30_000,
  },
});
