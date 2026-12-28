import { describe, it, test } from 'node:test'
import { registerDrivers, registerLifecycle, registerProbes, registerCli, registerController, registerStorage } from './suites.mjs'

registerDrivers(describe, it)
registerLifecycle(test)
registerProbes(test)
registerCli(test)
registerController(test)
registerStorage(test)
