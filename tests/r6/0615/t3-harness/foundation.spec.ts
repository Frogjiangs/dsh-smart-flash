import { describe, it, test } from 'vitest'
import { registerCore, registerCodecs, registerGateway, registerPool, registerBridge } from './suites.mjs'

describe('Loopback ingress, affinity and Bridge v1', () => registerCore(test))
describe('Protocol codecs and precommit', () => registerCodecs(describe, it))
describe('Gateway lifecycle and client configuration', () => registerGateway(test))
describe('SQLite pool coordinator', () => registerPool(test))
describe('Bridge v1 and DSH compatibility', () => registerBridge(test))
