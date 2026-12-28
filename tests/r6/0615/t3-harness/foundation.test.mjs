import { describe, it, test } from 'node:test'
import { registerCore, registerCodecs, registerGateway, registerPool, registerBridge } from './suites.mjs'

registerCore(test)
registerCodecs(describe, it)
registerGateway(test)
registerPool(test)
registerBridge(test)
