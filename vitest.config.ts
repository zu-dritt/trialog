import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    // PGlite boots a Postgres in WebAssembly per test; give it room on slow CI runners.
    testTimeout: 30_000,
    // The same room for beforeAll and afterAll. vitest's own default is 10 s, and a file that boots
    // PGlite and imports its routes in beforeAll (tests/legacy-database.test.ts) failed as a whole
    // with «Hook timed out in 10000ms» when the machine was busy (hub #2241).
    hookTimeout: 30_000,
  },
});
