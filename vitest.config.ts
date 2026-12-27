import { defineConfig } from 'vitest/config'
export default defineConfig({test:{
  include:['tests/**/*.spec.ts','tests/**/*.spec.tsx'],
  setupFiles:['tests/r6/clock.ts'],
  // 只防卡死，不是题目的要求：要算几秒的题，在挤满的机器上十几秒跑不完。要多快由题自己量（clock.ts 的 stopwatch）。
  environment:'node', maxWorkers:4, testTimeout:60_000,hookTimeout:60_000
}})
