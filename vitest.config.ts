import { defineConfig } from 'vitest/config'
export default defineConfig({test:{
  include:['tests/**/*.spec.ts','tests/**/*.spec.tsx'],
  setupFiles:['tests/r6/clock.ts','tests/r6/warm-cadence.ts'],
  // Node 26 has a localStorage of its own, which would hide the one of the simulated browser.
  execArgv:['--no-experimental-webstorage'],
  environment:'node',
  // 只防卡死，不是题目的要求：要算几秒的题，在挤满的机器上十几秒跑不完。要多快由题自己量（clock.ts 的 stopwatch）。
  maxWorkers:4, testTimeout:180_000,hookTimeout:180_000
}})
