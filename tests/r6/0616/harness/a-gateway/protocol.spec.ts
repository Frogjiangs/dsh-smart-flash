import { describe, test } from 'vitest'
import { registerProtocol } from './protocol.cases.mjs'

describe('0.6.16 multi-harness gateway', () => registerProtocol(test))
