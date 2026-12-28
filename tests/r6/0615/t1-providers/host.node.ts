import { test } from 'node:test'
import { adapterCases } from './adapter-cases.ts'
import { hostCases } from './host-cases.ts'

adapterCases((name, run) => test(name, run))
hostCases((name, run) => test(name, run))
