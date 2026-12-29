import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  test: {
    environment: 'node',
    include: ["tests/**/*.test.ts", "!tests/dbg*.test.ts", "!tests/_dbg.ts", "!tests/_m3dbg*.test.ts", "!tests/_tok.test.ts", "!tests/_face.test.ts", "!tests/_ai.test.ts"],
    testTimeout: 60000
  }
})
