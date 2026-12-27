/** C03 · 变异探针配置：与 vitest.config.ts 相同，另加一个按 C03_MUTANT 改坏 RESIDENT 的 setup。 */
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
const root = fileURLToPath(new URL('../../../../../', import.meta.url))
export default defineConfig({ root, test: {
  include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
  environment: 'node', maxWorkers: 2, testTimeout: 15_000, hookTimeout: 15_000,
  setupFiles: [fileURLToPath(new URL('./resident-mutant.setup.ts', import.meta.url))],
} })
