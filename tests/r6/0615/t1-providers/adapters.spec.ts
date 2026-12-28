import { it } from 'vitest'
import { adapterCases } from './adapter-cases.ts'

adapterCases((name, run) => it(name, run))
