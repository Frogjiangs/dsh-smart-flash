import { test } from 'node:test'
import * as suites from './suites.mjs'

for (const register of Object.values(suites)) register(test)
