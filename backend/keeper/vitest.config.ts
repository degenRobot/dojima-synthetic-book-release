import { defineConfig } from 'vitest/config'

// credit/gateway/process.test.mjs is a node:test suite run by `npm test`, not a vitest file.
export default defineConfig({
  test: { include: ['**/*.test.ts'], exclude: ['**/node_modules/**'] },
})
