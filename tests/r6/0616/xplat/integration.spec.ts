import { test } from 'vitest'
import { registerCli, registerController, registerStorage } from './suites.mjs'

registerCli(test)
registerController(test)
registerStorage(test)
