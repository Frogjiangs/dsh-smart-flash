import { it } from 'vitest'
import { hostCases } from './host-cases.ts'

hostCases((name, run) => it(name, run))
