import { test } from 'node:test'
import * as suites from './suites.mjs'

// files.test.mjs runs the slower suite of real writes.
for (const [name, register] of Object.entries(suites)) if (name !== 'registerCommunityFiles') register(test)
