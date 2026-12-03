import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@laodou/contracts': path.join(rootDir, 'packages/contracts/src/index.ts'),
      '@laodou/domain': path.join(rootDir, 'packages/domain/src/index.ts'),
      '@laodou/edge-daemon': path.join(rootDir, 'apps/edge-daemon/src/index.ts'),
    },
  },
  test: {
    include: [
      'tests/contracts/**/*.test.ts',
      'packages/*/src/**/*.test.ts',
      'apps/*/src/**/*.test.ts',
    ],
    environment: 'node',
  },
});
