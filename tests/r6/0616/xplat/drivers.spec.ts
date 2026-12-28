import { describe, it, test } from 'vitest'
import { registerDrivers, registerLifecycle, registerProbes } from './suites.mjs'

registerDrivers(describe, it)
registerLifecycle(test)
registerProbes(test)
