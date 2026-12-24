import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // DSH Web seeds React as a platform module; Node tests use a stub so
      // modules that import React can be loaded without adding a dependency.
      react: fileURLToPath(new URL('./tests/support/react-stub.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
