import { test } from 'vitest'
import { registerCommands, registerFiles, registerDoctor, registerSyntax } from './suites.mjs'

registerCommands(test)
registerFiles(test)
registerDoctor(test)
registerSyntax(test)
